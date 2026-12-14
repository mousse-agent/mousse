import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { engineLimits, packagedBuild } from '../limits'
import { ACCOUNT_ACCESS_VARIABLE, accountAccess, PLUS_URL_VARIABLE, plusUrl } from '../plusAddress'
import type { AppPipe } from './appChannel'

const BINARY = process.platform === 'win32' ? 'mousse-helper.exe' : 'mousse-helper'

/**
 * Where this code sits in a checkout of Mousse: its source, the app's bundle in `out/main` (and its `chunks`), or
 * the daemon's bundle in `out/cli`, which a development app starts.
 */
const CHECKOUT_LAYOUTS = [
  ['src', 'mms', 'netEngine', 'helper'],
  ['out', 'main'],
  ['out', 'main', 'chunks'],
  ['out', 'cli']
]

function checkoutRoot(moduleFolder: string): string | undefined {
  if (/[\\/]app\.asar(?:[\\/]|$)/iu.test(moduleFolder)) return undefined
  const parts = moduleFolder.split(/[\\/]+/u).filter(Boolean)
  for (const tail of CHECKOUT_LAYOUTS) {
    const at = parts.length - tail.length
    if (
      at < 1 ||
      !tail.every((part, index) => parts[at + index]!.toLowerCase() === part.toLowerCase())
    )
      continue
    const root = resolve(moduleFolder, ...tail.map(() => '..'))
    try {
      if (
        (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: unknown })
          .name === 'mousse'
      )
        return root
    } catch {
      // Not a checkout.
    }
  }
  return undefined
}

/**
 * The helper binary (design §1). An installed app runs only its own `resources/net-helper/mousse-helper[.exe]`
 * (beside its executable too, for the daemon an installed app runs). A checkout runs `MOUSSE_NET_HELPER`, else the
 * one `scripts/build-net-helper.mjs` built. Undefined when there is none: networking is not in this build.
 */
export function findNetHelper(
  options: {
    packaged?: boolean
    resources?: string
    executable?: string
    env?: NodeJS.ProcessEnv
    moduleFolder?: string
  } = {}
): string | undefined {
  const packaged = options.packaged ?? packagedBuild()
  const resources = options.resources ?? (process as { resourcesPath?: string }).resourcesPath
  const executable = options.executable ?? process.execPath
  if (packaged) {
    const candidates: string[] = []
    if (resources) candidates.push(join(resources, 'net-helper', BINARY))
    if (/^mousse(?:-cli)?(?:\.exe)?$/iu.test(basename(executable)))
      candidates.push(join(dirname(executable), 'resources', 'net-helper', BINARY))
    return candidates.find((path) => existsSync(path))
  }
  const named = (options.env ?? process.env).MOUSSE_NET_HELPER?.trim()
  if (named) return existsSync(named) ? named : undefined
  const root = checkoutRoot(options.moduleFolder ?? dirname(fileURLToPath(import.meta.url)))
  const built = root && join(root, 'native', 'net-helper', 'target', 'package', BINARY)
  return built && existsSync(built) ? built : undefined
}

/**
 * The engine commit an installed app's helper was built from: `ENGINE_COMMIT` beside it, which
 * `scripts/build-net-helper.mjs` writes from the commit the app pins. Undefined when there is none.
 */
export function packagedHelperCommit(binary: string): string | undefined {
  try {
    const commit = readFileSync(join(dirname(binary), 'ENGINE_COMMIT'), 'utf8')
      .trim()
      .toLowerCase()
    return /^[0-9a-f]{7,64}$/.test(commit) ? commit : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether a helper's build (`<commit>[-dirty]+<profile>`, as `--version` and hello say) is a clean release build of
 * `commit`. Either commit may be abbreviated (at least 7 digits).
 */
export function helperBuildMatches(build: unknown, commit: string): boolean {
  if (typeof build !== 'string') return false
  const match = /^([0-9a-f]{7,64})\+release$/i.exec(build.trim())
  if (!match) return false
  const reported = match[1]!.toLowerCase(),
    pinned = commit.trim().toLowerCase()
  return pinned.length >= 7 && (reported.startsWith(pinned) || pinned.startsWith(reported))
}

const FILE_KEY_VARIABLE = 'MOUSSE_NET_ENGINE_INSECURE_FILE_KEY'

/**
 * Whether the identity key goes to a plain file instead of the OS keystore (`MOUSSE_NET_ENGINE_INSECURE_FILE_KEY=1`): for
 * tests and development runs only, where no keystore can be unlocked (a daemon started over SSH on macOS). Like the
 * owner checks' controls, an installed app ignores it and says so: its keys always go to the keystore.
 */
export function readInsecureFileKey(
  env: NodeJS.ProcessEnv,
  packaged = packagedBuild()
): { on: boolean; problems: string[] } {
  const raw = env[FILE_KEY_VARIABLE]?.trim()
  if (!raw) return { on: false, problems: [] }
  if (packaged)
    return { on: false, problems: [`${FILE_KEY_VARIABLE} is ignored by an installed app`] }
  if (raw !== '1')
    return {
      on: false,
      problems: [`${FILE_KEY_VARIABLE}=${JSON.stringify(raw)} is not 1; the keystore is used`]
    }
  return { on: true, problems: [] }
}

let fileKey: { on: boolean; problems: string[] } | undefined

/** Whether this process keeps new identity keys in a file (read once; see `readInsecureFileKey`). */
export function insecureFileKey(): boolean {
  fileKey ??= readInsecureFileKey(process.env)
  return fileKey.on
}

/** What was wrong with the file-key variable, reported with the limits. */
export function insecureFileKeyProblems(): readonly string[] {
  fileKey ??= readInsecureFileKey(process.env)
  return fileKey.problems
}

/**
 * The address the helper listens on before Settings → Reach saves its routes: loopback (`127.0.0.1`), so nothing faces
 * the LAN, and no firewall asks, until LAN is turned on there; or `MOUSSE_NET_ENGINE_HELPER_LISTEN_IP` (checks).
 * Saved routes decide from then on.
 */
export function helperListenIp(env: NodeJS.ProcessEnv = process.env): string {
  return env.MOUSSE_NET_ENGINE_HELPER_LISTEN_IP?.trim() || '127.0.0.1'
}

/** The helper's id for a profile: 32 hex digits (a profile's UUID without its dashes, else a digest of it). */
export function helperProfileId(profileId: string): string {
  const plain = profileId.replace(/-/g, '').toLowerCase()
  return /^[0-9a-f]{32}$/.test(plain)
    ? plain
    : createHash('sha256').update(profileId).digest('hex').slice(0, 32)
}

/** One run of a helper: its stdio as the app channel's pipe, how it ended, and a kill. */
export interface LaunchedHelper {
  pipe: AppPipe
  /** Settles when the process is gone, with what it said on stderr last. */
  exited: Promise<{ code: number | null; signal: string | null; stderr: string }>
  kill(): void
  pid?: number
}

/**
 * The helper's environment: the app's, without the app's own `MOUSSE_NET_*` variables the helper does not know
 * (it refuses to start on one; `MOUSSE_NET_ENGINE_*` and `MOUSSE_NET_HELPER` it ignores).
 *
 * Direct QUIC is on by default in the helper (engine v1.4.2), so a session that starts through a relay may move to a
 * UDP path punched through both routers; the helper gets no `MOUSSE_NET_QUIC` then. The kill switch is
 * `MOUSSE_NET_QUIC=0` in this service's environment: the helper then gets that and no `MOUSSE_NET_QUIC_*` variable,
 * and opens no UDP socket.
 *
 * Mousse Plus is on: the helper gets `MOUSSE_NET_PLUS_URL`, the default Plus address unless the app's environment
 * names another one or `off`, or the profile's Labs setting (`plusSetting`) names another one ({@link plusUrl}).
 */
export function helperEnv(env: NodeJS.ProcessEnv = process.env, plusSetting?: string): NodeJS.ProcessEnv {
  const out = { ...env }
  for (const name of ['MOUSSE_NET_QA_OPT_IN', 'MOUSSE_NET_REPO']) delete out[name]
  const plus = plusUrl(env, { localHttp: !packagedBuild(), setting: plusSetting })
  if (plus) out[PLUS_URL_VARIABLE] = plus
  else delete out[PLUS_URL_VARIABLE]
  const account = accountAccess(env, plus)
  if (account) out[ACCOUNT_ACCESS_VARIABLE] = account
  else delete out[ACCOUNT_ACCESS_VARIABLE]
  if (directQuicOff(env)) {
    for (const name of Object.keys(out)) if (name.startsWith('MOUSSE_NET_QUIC_')) delete out[name]
    out.MOUSSE_NET_QUIC = '0'
  } else {
    delete out.MOUSSE_NET_QUIC
  }
  return out
}

/**
 * The environment for one helper binary. A development checkout may still hold a helper built from an older pin, and
 * a helper refuses to start on a `MOUSSE_NET_*` setting it does not know: so outside an installed app, account access
 * goes only to a helper whose `ENGINE_COMMIT` stamp is the checkout's own pin, or when the app's environment sets it.
 * An installed app's helper is always its own pin (`HelperMismatch` stops any other).
 */
export function envForBinary(
  binary: string,
  env: NodeJS.ProcessEnv,
  options: { packaged?: boolean; appEnv?: NodeJS.ProcessEnv; pinned?: string } = {}
): NodeJS.ProcessEnv {
  const packaged = options.packaged ?? packagedBuild()
  const appEnv = options.appEnv ?? process.env
  if (packaged || env[ACCOUNT_ACCESS_VARIABLE] === undefined || appEnv[ACCOUNT_ACCESS_VARIABLE]?.trim()) return env
  const pinned = options.pinned ?? checkoutPin()
  const built = packagedHelperCommit(binary)
  if (pinned && built && pinned === built) return env
  const out = { ...env }
  delete out[ACCOUNT_ACCESS_VARIABLE]
  return out
}

/** This checkout's pinned engine commit (`native/net-helper/ENGINE_COMMIT`), or undefined. */
function checkoutPin(): string | undefined {
  const root = checkoutRoot(dirname(fileURLToPath(import.meta.url)))
  if (!root) return undefined
  try {
    const commit = readFileSync(join(root, 'native', 'net-helper', 'ENGINE_COMMIT'), 'utf8').trim().toLowerCase()
    return /^[0-9a-f]{40}$/.test(commit) ? commit : undefined
  } catch {
    return undefined
  }
}

/** Whether Direct QUIC is turned off for this service (`MOUSSE_NET_QUIC=0`, the kill switch). */
export function directQuicOff(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MOUSSE_NET_QUIC?.trim() === '0'
}

/** The arguments of a helper for `state`; the identity key goes to a plain file only when `insecureFileKey`. */
export function helperArgs(state: string, command: string[], insecureFileKey: boolean): string[] {
  return [...(insecureFileKey ? ['--insecure-file-key'] : []), '--state', state, ...command]
}

/**
 * The arguments of `init` for a new endpoint, run for the app: it exits when its stdin closes (§1). `settingsFrom`:
 * the endpoint folder set aside when this computer's key was lost, whose listener settings the new one keeps.
 */
export function initArgs(
  state: string,
  profile: string,
  insecureFileKey: boolean,
  settingsFrom?: string
): string[] {
  return helperArgs(
    state,
    ['init', '--app', '--profile', profile, ...(settingsFrom ? ['--settings-from', settingsFrom] : [])],
    insecureFileKey
  )
}

/**
 * The helper's exit statuses the app acts on, as its app-protocol doc lists them (0, 2 and 3 are its others). The
 * app decides on these numbers only; stderr is for people.
 */
export const HELPER_EXIT = {
  /** The key (or relay seed) is gone for good: every place it could be said so. */
  identityLost: 20,
  /** The keystore is locked; nothing was decided. */
  keystoreLocked: 21,
  /** This build is not the signed one and can't read the signed build's key. */
  keystoreOtherBuild: 22,
  /** `init` could not store a new key. */
  keystoreStoreFailed: 23
} as const

/** A helper command that ended unasked: what it said last on stderr, and its exit status. */
export class HelperExited extends Error {
  constructor(
    message: string,
    readonly code: number | null
  ) {
    super(message)
  }
}

/**
 * `init`'s stdio. Its stdin is a pipe the daemon holds open and never writes: when the daemon is gone, even killed
 * outright, the pipe closes and `init` exits, as `serve --app` does.
 */
export const INIT_STDIO = ['pipe', 'ignore', 'pipe'] as const

/**
 * Runs `init` for a new endpoint; rejects with what the helper said and its exit status (`HelperExited`), or with
 * `HelperNeedsGlibc` when it could not load.
 */
export function initEndpoint(
  binary: string,
  state: string,
  profile: string,
  insecureFileKey: boolean,
  settingsFrom?: string,
  env: NodeJS.ProcessEnv = helperEnv()
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(binary, initArgs(state, profile, insecureFileKey, settingsFrom), {
      stdio: [...INIT_STDIO],
      env,
      windowsHide: true
    })
    child.stdin.on('error', () => undefined)
    const stderrMax = engineLimits().helperStderrMaxBytes
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (text: string) => (stderr = (stderr + text).slice(-stderrMax)))
    const timer = setTimeout(() => child.kill(), engineLimits().helperInitDeadlineMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(new Error(error.message))
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      const glibc = glibcNeeded(stderr)
      if (code === 0) resolvePromise()
      else reject(glibc ? new HelperNeedsGlibc(glibc) : new HelperExited(lastLine(stderr) || `init exited ${code}`, code))
    })
  })
}

/**
 * The newest glibc a helper that could not load asked for, as `2.39`, from the Linux loader's own words on stderr
 * ("version `GLIBC_2.39' not found"); undefined when it said nothing of the kind.
 */
export function glibcNeeded(stderr: string): string | undefined {
  const older = (a: string, b: string) => {
    const x = a.split('.').map(Number),
      y = b.split('.').map(Number)
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0)
    return false
  }
  let newest: string | undefined
  for (const match of stderr.matchAll(/version [`']GLIBC_(\d+(?:\.\d+)+)' not found/g))
    if (!newest || older(newest, match[1])) newest = match[1]
  return newest
}

/** A helper the loader refused to start: this computer's glibc is older than the one it was built for. */
export class HelperNeedsGlibc extends Error {
  constructor(readonly version: string) {
    super(`needs glibc ${version}`)
  }
}

export function lastLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  return (lines[lines.length - 1] ?? '').replace(/^error:\s*/i, '')
}

/**
 * Starts `serve --app --front` for `state` and wraps its stdin and stdout as the app channel's pipe. `port` fixes the
 * port it listens on from then on (without it, the port of its first start is kept). With `--front` the helper listens
 * on loopback only and this service opens every LAN-facing socket and mDNS for it (`front.ts`), so the OS names Mousse.
 */
export function launchHelper(
  binary: string,
  state: string,
  insecureFileKey: boolean,
  port?: number,
  env: NodeJS.ProcessEnv = helperEnv()
): LaunchedHelper {
  const child = spawn(
    binary,
    helperArgs(
      state,
      [
        'serve',
        '--app',
        '--front',
        '--listen-ip',
        helperListenIp(),
        ...(port === undefined ? [] : ['--port', String(port)])
      ],
      insecureFileKey
    ),
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
      windowsHide: true
    }
  )
  const stderrMax = engineLimits().helperStderrMaxBytes
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (text: string) => (stderr = (stderr + text).slice(-stderrMax)))
  const closeListeners: Array<() => void> = []
  let closed = false
  const closeOnce = () => {
    if (closed) return
    closed = true
    for (const listener of closeListeners.splice(0)) listener()
  }
  const exited = new Promise<{ code: number | null; signal: string | null; stderr: string }>(
    (resolvePromise) => {
      child.on('error', (error) => {
        stderr += `\n${error.message}`
        closeOnce()
        resolvePromise({ code: null, signal: null, stderr })
      })
      child.on('exit', (code, signal) => {
        closeOnce()
        // What the helper wrote last on its way out arrives before its streams close. A process it started (an ssh
        // client) may hold stderr open past its exit, so that wait is bounded.
        const done = () => {
          clearTimeout(drain)
          resolvePromise({ code, signal, stderr })
        }
        const drain = setTimeout(done, engineLimits().helperStderrDrainMs)
        drain.unref?.()
        child.stderr.once('close', done)
        if (child.stderr.closed) done()
      })
    }
  )
  // A write to a helper that is gone is lost with it; the pipe closes on its exit.
  child.stdin.on('error', () => undefined)
  child.stdout.on('end', closeOnce)
  const pipe: AppPipe = {
    write: (bytes) => (closed || child.stdin.destroyed ? true : child.stdin.write(bytes)),
    onDrain: (listener) => void child.stdin.on('drain', listener),
    onData: (listener) => void child.stdout.on('data', (chunk: Buffer) => listener(chunk)),
    onClose: (listener) => (closed ? setImmediate(listener) : void closeListeners.push(listener)),
    // Closing stdin is the helper's cue to send GOAWAY and exit (§1).
    close: () => {
      if (!child.stdin.destroyed) child.stdin.end()
    }
  }
  return {
    pipe,
    exited,
    pid: child.pid,
    kill: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
  }
}
