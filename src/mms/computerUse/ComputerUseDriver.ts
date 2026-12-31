import { execFile, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { CUA_DRIVER_VERSION, CUA_INSTALL_PS1, CUA_INSTALL_SH, cuaInstallCommand, cuaInstallerEnv, driverPin, type ComputerDriverSource, type ComputerUseStatus } from '../../shared/computerUse'
import { trackChildProcess } from '../diagnostics/liveCounts'
import { OwnedStdioClientTransport } from '../integrations/mcp/ownedStdioTransport'
import { currentDesktopVariables } from '../harness/graphicalSession'
import { mousseVersion } from '../appVersion'
import { driverUpdates, type DriverUpdates } from './driverUpdates'

/**
 * Cua Driver as Mousse uses it (`src/shared/computerUse.ts`): found on this computer (the path the person chose, the
 * installer's own folder, or the PATH), installed on request with the official installer at the version this Mousse
 * uses (`CUA_DRIVER_VERSION`), and run as one MCP server (`cua-driver mcp`) that every turn's computer tools share. One
 * per profile; the installs they run are the computer's, one at a time (`driverUpdates`).
 *
 * A driver Mousse found by itself and that is older than that version is updated by itself, once per run of Mousse for
 * that driver, after the turns using it end; its MCP server starts again at the next call. A newer one, or one the
 * person chose, is never changed: Settings says how it differs.
 */

/** How long a found driver's version is trusted before Settings or a turn looks again. */
const STATUS_TTL_MS = 60_000
/** How long `cua-driver --version` may take. */
const VERSION_TIMEOUT_MS = 8_000
/** How long the installer may run before it is stopped. */
const INSTALL_TIMEOUT_MS = 10 * 60_000
/** How long starting the MCP server and its first listing may take. */
const CONNECT_TIMEOUT_MS = 30_000
/** Longest error line kept. */
const MAX_ERROR = 300

/**
 * Cua Driver sends usage telemetry unless told not to. Every driver process Mousse starts gets it off for that process,
 * and the driver's saved preference is set off once it is found or installed (`cua-driver telemetry disable`). It also
 * looks for its own updates at start; Mousse decides the version, so that is off too.
 */
export const DRIVER_TELEMETRY_OFF_ENV: Readonly<Record<string, string>> = { CUA_DRIVER_RS_TELEMETRY_ENABLED: '0', CUA_TELEMETRY_ENABLED: '0', CUA_DRIVER_RS_UPDATE_CHECK: 'false' }
const driverEnv = (): NodeJS.ProcessEnv => ({ ...process.env, ...DRIVER_TELEMETRY_OFF_ENV })

/**
 * The driver's own update check (`check_for_update`): left out of the tools agents see, since the driver updates with
 * Mousse, never on its own.
 */
export const DRIVER_HIDDEN_TOOLS: ReadonlySet<string> = new Set(['check_for_update'])

/** Tests never run the real installer or look at this computer's driver by themselves. */
const underTest = (): boolean => process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST)

/** How long after the service starts the driver is looked at, so an update to the pinned version starts early. */
const START_CHECK_MS = 20_000

export interface DriverTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface DriverCallResult {
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>
  isError?: boolean
  structuredContent?: unknown
}

export interface ComputerUseDriverOptions {
  /** The setting now: whether computer use is on, and the driver the person chose. */
  settings(): { enabled: boolean; driverPath?: string }
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  /** Whether a file is there. Tests replace it. */
  exists?(path: string): boolean
  /** `cua-driver --version`'s output, or a thrown error. Tests replace it. */
  version?(path: string): Promise<string>
  /** Runs the official installer for `version`; resolves when it exits 0. Tests replace it. */
  runInstaller?(platform: NodeJS.Platform, version: string): Promise<void>
  /** Runs `cua-driver telemetry disable`. Tests replace it. */
  telemetryOff?(path: string): Promise<void>
  /** An MCP client connected to `path mcp`. Tests replace it. */
  connect?(path: string): Promise<DriverConnection>
  /** The driver version this Mousse uses (`CUA_DRIVER_VERSION`). Tests replace it. */
  pinnedVersion?: string
  /** Whether `threadId`'s turn still runs: a driver a running turn used is not updated under it. */
  turnActive?(threadId: string): boolean
  /** The computer's installer runs, shared by every profile. Tests replace it. */
  updates?: DriverUpdates
}

/** What the tools need of a running driver. */
export interface DriverConnection {
  listTools(): Promise<DriverTool[]>
  instructions(): string | undefined
  callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<DriverCallResult>
  close(): Promise<void>
}

function line(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR)
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** The driver's file names on `platform`: Windows looks for the `.exe`. */
function binaryNames(platform: NodeJS.Platform): string[] {
  return platform === 'win32' ? ['cua-driver.exe'] : ['cua-driver']
}

/** Where the official installer puts the driver by default: its own folder first. */
export function defaultDriverPaths(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string[] {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
    return [join(local, 'Programs', 'Cua', 'cua-driver', 'bin', 'cua-driver.exe')]
  }
  return [join(home, '.local', 'bin', 'cua-driver'), '/usr/local/bin/cua-driver', '/opt/homebrew/bin/cua-driver']
}

/**
 * The driver to use and where it came from, or undefined when there is none. A chosen path is the only one tried.
 * Otherwise the installer's own folder comes first, so the driver Mousse installed or updated is the one it runs even
 * when an older copy is earlier on the PATH; then the PATH, then the other usual folders.
 */
export function locateDriver(input: { chosen?: string; platform: NodeJS.Platform; env: NodeJS.ProcessEnv; home: string; exists?: (path: string) => boolean }): { path: string; source: ComputerDriverSource } | undefined {
  const exists = input.exists ?? isFile
  if (input.chosen) return exists(input.chosen) ? { path: input.chosen, source: 'chosen' } : undefined
  const [installed] = defaultDriverPaths(input.platform, input.env, input.home)
  if (installed && exists(installed)) return { path: installed, source: 'default' }
  const names = binaryNames(input.platform)
  const pathVar = input.env.PATH ?? input.env.Path ?? ''
  for (const dir of pathVar.split(input.platform === 'win32' ? ';' : delimiter)) {
    if (!dir.trim()) continue
    for (const name of names) {
      const candidate = join(dir.trim().replace(/^"|"$/g, ''), name)
      if (exists(candidate)) return { path: candidate, source: 'path' }
    }
  }
  for (const candidate of defaultDriverPaths(input.platform, input.env, input.home)) if (exists(candidate)) return { path: candidate, source: 'default' }
  return undefined
}

/** `cua-driver 0.38.0 — ...` → `0.38.0`. */
export function parseDriverVersion(output: string): string | undefined {
  return /cua-driver\s+v?(\d+\.\d+\.\d+[\w.+-]*)/i.exec(output)?.[1] ?? /\bv?(\d+\.\d+\.\d+[\w.+-]*)/.exec(output)?.[1]
}

function runVersion(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(path, ['--version'], { timeout: VERSION_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024, env: driverEnv() }, (error, stdout, stderr) => {
      if (error) reject(error)
      else resolve(`${stdout}\n${stderr}`)
    })
  })
}

/**
 * Why the installer failed, from its output: its last `error:` line, leaving out the retries it went on from and the
 * hints to set `CUA_DRIVER_RS_VERSION` (Mousse sets it); else its last line.
 */
export function installerReason(output: string, code: number | null): string {
  const lines = output.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean)
  const errors = lines.filter((entry) => /^error:/i.test(entry) && !/retrying|CUA_DRIVER_RS_VERSION/.test(entry))
  const reason = errors.at(-1)?.replace(/^error:\s*/i, '') ?? lines.at(-1)
  return reason ?? `The installer stopped with code ${code}.`
}

/** The installer of `version`: both official installers install exactly the version `CUA_DRIVER_RS_VERSION` names. */
function runInstaller(platform: NodeJS.Platform, version: string): Promise<void> {
  if (underTest()) return Promise.reject(new Error('The installer is not run from tests.'))
  const [command, args] = platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `irm ${CUA_INSTALL_PS1} | iex`]] as const
    // pipefail: a failed download fails the install, instead of an empty script exiting 0.
    : ['/bin/bash', ['-c', `set -o pipefail; curl -fsSL ${CUA_INSTALL_SH} | /bin/bash`]] as const
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false, env: { ...driverEnv(), ...cuaInstallerEnv(version) } })
    trackChildProcess(child, 'installer')
    let tail = ''
    const keep = (chunk: Buffer) => { tail = (tail + chunk.toString('utf8')).slice(-4_000) }
    child.stdout?.on('data', keep)
    child.stderr?.on('data', keep)
    const timer = setTimeout(() => child.kill(), INSTALL_TIMEOUT_MS)
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(installerReason(tail, code)))
    })
  })
}

/** Not from tests: it writes the settings file of the person whose computer runs them, once per started service. */
function runTelemetryOff(path: string): Promise<void> {
  if (underTest()) return Promise.resolve()
  return new Promise((resolve) => {
    execFile(path, ['telemetry', 'disable'], { timeout: VERSION_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024, env: driverEnv() }, () => resolve())
  })
}

async function connectDriver(path: string): Promise<DriverConnection> {
  const transport = new OwnedStdioClientTransport({ command: path, args: ['mcp'], env: { ...DRIVER_TELEMETRY_OFF_ENV }, desktop: currentDesktopVariables })
  const client = new Client({ name: 'mousse', version: mousseVersion() }, { capabilities: {} })
  try {
    await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS })
  } catch (error) {
    // A driver that started but never answered must not stay running.
    await client.close().catch(() => undefined)
    await transport.close().catch(() => undefined)
    throw error
  }
  return {
    listTools: async () => {
      const tools: DriverTool[] = []
      let cursor: string | undefined
      do {
        const page = await client.listTools(cursor ? { cursor } : {}, { timeout: CONNECT_TIMEOUT_MS })
        for (const tool of page.tools) tools.push({ name: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema as Record<string, unknown> })
        cursor = page.nextCursor
      } while (cursor && tools.length < 500)
      return tools
    },
    instructions: () => client.getInstructions(),
    // No timeout of its own: a driver action can take a while (a script, a recording), and the turn's stop aborts it.
    callTool: async (name, args, signal) => await client.callTool({ name, arguments: args }, undefined, { signal, timeout: 10 * 60_000 }) as DriverCallResult,
    close: async () => { await client.close() }
  }
}

/** Emits `changed` when its state changes on its own: an install or update started, ended or failed. */
export class ComputerUseDriver extends EventEmitter {
  private readonly platform: NodeJS.Platform
  private readonly env: NodeJS.ProcessEnv
  private readonly home: string
  private readonly pinned: string
  private readonly updates: DriverUpdates
  private readonly leave: () => void
  private cached: { key: string; at: number; status: ComputerUseStatus } | undefined
  /** Counts looks, so an older look that ends after a newer one changes nothing. */
  private looks = 0
  /** A person's install where no driver ran: the tools stay unlisted until its last look has answered. */
  private installing: Promise<ComputerUseStatus> | undefined
  private installError: string | undefined
  /** The update of a driver that runs (by itself, or the person's Update or Retry): its tools stay listed. */
  private updating: Promise<ComputerUseStatus> | undefined
  private connection: { path: string; ready: Promise<DriverConnection> } | undefined
  private tools: { path: string; list: DriverTool[] } | undefined
  /** Drivers whose saved telemetry preference was set off. */
  private readonly telemetryOffFor = new Set<string>()
  /** Calls and listings under way. */
  private inFlight = 0
  /** Threads whose turn used the driver; one whose turn ended no longer holds it. */
  private readonly usedBy = new Set<string>()
  private startTimer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly options: ComputerUseDriverOptions) {
    super()
    this.platform = options.platform ?? process.platform
    this.env = options.env ?? process.env
    this.home = options.home ?? homedir()
    this.pinned = options.pinnedVersion ?? CUA_DRIVER_VERSION
    this.updates = options.updates ?? driverUpdates
    this.leave = this.updates.join({
      idle: () => this.idle(),
      close: () => this.close(),
      changed: () => {
        // A run ended: the driver may be another version now, whichever profile ran it. A look that started during the
        // run may have read the old version: it changes nothing.
        if (!this.updates.phase()) {
          this.cached = undefined
          ++this.looks
        }
        this.emit('changed')
      }
    })
  }

  /** The driver now, as Settings shows it. `refresh`: look again now, not from the last minute's answer. */
  async status(refresh = false): Promise<ComputerUseStatus> {
    if (this.installing) return this.present({ ...this.statusBase(this.options.settings().enabled), state: 'installing' })
    return this.present(await this.look(refresh))
  }

  /** `status` without the installer's early answer: the installer's own last look runs through it. */
  private async look(refresh: boolean): Promise<ComputerUseStatus> {
    const { enabled, driverPath } = this.options.settings()
    const base = this.statusBase(enabled)
    const key = driverPath ?? ''
    if (!refresh && this.cached && this.cached.key === key && Date.now() - this.cached.at < STATUS_TTL_MS) return { ...this.cached.status, ...base }
    const look = ++this.looks
    const found = this.locate(driverPath)
    let status: ComputerUseStatus
    if (!found) {
      status = this.missingStatus(base, driverPath)
    } else {
      try {
        const version = parseDriverVersion(await (this.options.version ?? runVersion)(found.path))
        status = version ? { ...base, state: 'found', path: found.path, source: found.source, version } : { ...base, state: 'broken', path: found.path, source: found.source, error: "It ran but didn't say its version." }
        if (version && !this.telemetryOffFor.has(found.path)) {
          this.telemetryOffFor.add(found.path)
          void (this.options.telemetryOff ?? runTelemetryOff)(found.path).catch(() => undefined)
        }
      } catch (error) {
        status = { ...base, state: 'broken', path: found.path, source: found.source, error: line(error) }
      }
    }
    if (look !== this.looks) return status
    this.cached = { key, at: Date.now(), status }
    // Another driver than the one running now: the next call starts that one.
    if (this.connection && this.connection.path !== status.path) void this.close()
    this.updateIfOlder(status)
    return status
  }

  private statusBase(enabled: boolean): Pick<ComputerUseStatus, 'enabled' | 'installable' | 'installCommand' | 'pinnedVersion'> {
    const command = cuaInstallCommand(this.platform, this.pinned)
    return { enabled, installable: command !== undefined, ...(command ? { installCommand: command } : {}), pinnedVersion: this.pinned }
  }

  /** A driver Mousse found by itself (not the person's choice) that runs. */
  private ownFound(status: ComputerUseStatus): boolean {
    return status.state === 'found' && status.source !== 'chosen' && Boolean(status.path)
  }

  /** A status with how its driver compares with the pinned version, and Mousse's update of it. */
  private present(status: ComputerUseStatus): ComputerUseStatus {
    const pin = status.state === 'found' ? driverPin(status.version, this.pinned) : undefined
    const out: ComputerUseStatus = { ...status, pinnedVersion: this.pinned, ...(pin ? { pin } : {}) }
    if (!this.ownFound(status)) return out
    const running = this.updates.phase()
    if (this.updating || (running && pin === 'older')) return { ...out, update: running ?? 'running' }
    const failure = pin === 'older' ? this.updates.failed() : undefined
    return failure ? { ...out, update: 'failed', updateError: line(failure) } : out
  }

  /**
   * Starts the update of a driver Mousse found by itself that is older than the pinned version, while computer use is
   * on: once per driver and run of Mousse, so a failing installer is not run again and again (Settings offers Retry).
   */
  private updateIfOlder(status: ComputerUseStatus): void {
    if (!status.enabled || !this.ownFound(status) || !status.version || driverPin(status.version, this.pinned) !== 'older') return
    if (this.installing || this.updating || this.updates.phase() || cuaInstallCommand(this.platform) === undefined) return
    if (!this.updates.tryOnce(status.path!, status.version)) return
    void this.update().catch(() => undefined)
  }

  private locate(driverPath: string | undefined): { path: string; source: ComputerDriverSource } | undefined {
    return locateDriver({ chosen: driverPath, platform: this.platform, env: this.env, home: this.home, exists: this.options.exists })
  }

  private missingStatus(base: Pick<ComputerUseStatus, 'enabled' | 'installable' | 'installCommand'>, driverPath: string | undefined): ComputerUseStatus {
    return { ...base, state: 'missing', ...(driverPath ? { path: driverPath, source: 'chosen' as const, error: 'No file there.' } : {}), ...(this.installError ? { error: this.installError } : {}) }
  }

  /** The last answer of `status`, without looking (for a listing, which can't wait). Undefined before the first look. */
  known(): ComputerUseStatus | undefined {
    const { driverPath } = this.options.settings()
    // The installer runs: the tools stay unlisted until it ends and its last look has answered.
    if (this.installing) return this.present({ ...this.statusBase(this.options.settings().enabled), state: 'installing' })
    const key = driverPath ?? ''
    if (!this.cached || this.cached.key !== key) {
      // Whether a driver is there at all is a look at files, answered now: the first listing already leaves out the
      // tools of a missing driver, so a thread's tool list doesn't change between its first turn and the next.
      if (!this.locate(driverPath)) {
        const status = this.missingStatus(this.statusBase(this.options.settings().enabled), driverPath)
        ++this.looks
        this.cached = { key, at: Date.now(), status }
        return this.present(status)
      }
      // A driver is there: its version is asked for the next listing; this one counts as unknown.
      void this.status().catch(() => undefined)
      return undefined
    }
    if (Date.now() - this.cached.at >= STATUS_TTL_MS) void this.status().catch(() => undefined)
    return this.present(this.cached.status)
  }

  /**
   * The person's Install, Reinstall, Update or Retry. Where a driver Mousse found by itself runs and is older than the
   * pinned version, it is that driver's update; a driver as new or newer is left as it is. Otherwise the official
   * installer runs once at a time, then looks again. It counts as installing until that last look has answered, so a
   * second click meanwhile gets the same answer and never starts a second installer. A failed installer is said in this
   * answer even when a driver that runs was already there (`found` with `error`), so the person isn't told it installed;
   * the next look of the driver says `found` without it.
   */
  install(): Promise<ComputerUseStatus> {
    if (this.installing) return this.installing
    if (this.updating) return this.updating
    if (cuaInstallCommand(this.platform) === undefined) return this.status()
    const known = this.cached?.status
    if (known && this.ownFound(known)) return driverPin(known.version, this.pinned) === 'older' ? this.update() : this.status()
    this.installError = undefined
    let work: Promise<ComputerUseStatus> | undefined = undefined
    work = (async () => {
      let failed: string | undefined
      try {
        await this.updates.run(() => (this.options.runInstaller ?? runInstaller)(this.platform, this.pinned), 'install')
      } catch (error) {
        failed = this.installError = `The installer failed: ${line(error)}`
      }
      try {
        // The installer may have added its folder to the PATH of new processes only: its default folder is looked in too.
        const status = this.present(await this.look(true))
        return failed && !status.error ? { ...status, error: failed } : status
      } finally {
        if (this.installing === work) this.installing = undefined
        this.emit('changed')
      }
    })()
    this.installing = work
    this.emit('changed')
    return work
  }

  /**
   * Brings the driver that runs to the pinned version with the official installer, once the turns using it ended
   * (`driverUpdates`). Its tools stay listed meanwhile; calls are refused only while the installer runs.
   */
  private update(): Promise<ComputerUseStatus> {
    if (this.updating) return this.updating
    let work: Promise<ComputerUseStatus> | undefined = undefined
    work = (async () => {
      let failed = false
      try {
        await this.updates.run(() => (this.options.runInstaller ?? runInstaller)(this.platform, this.pinned), 'update')
      } catch {
        failed = true
      }
      try {
        const status = await this.look(true)
        // The installer said it finished, but the driver Mousse runs did not move: say so rather than try again.
        if (!failed && this.ownFound(status) && driverPin(status.version, this.pinned) === 'older') this.updates.fail(`The installer finished, but ${status.path} is still ${status.version}.`)
        return status
      } finally {
        if (this.updating === work) this.updating = undefined
        this.emit('changed')
      }
    })().then((status) => this.present(status))
    this.updating = work
    this.emit('changed')
    return work
  }

  /** Whether the installer runs now (its last look included). */
  isInstalling(): boolean {
    return this.installing !== undefined || this.updating !== undefined
  }

  /** No call runs, and no turn that used the driver still runs. */
  private idle(): boolean {
    if (this.inFlight > 0) return false
    for (const threadId of this.usedBy) if (!this.options.turnActive?.(threadId)) this.usedBy.delete(threadId)
    return this.usedBy.size === 0
  }

  /** The driver's path when it runs and computer use is on; undefined otherwise. */
  async ready(): Promise<string | undefined> {
    const status = await this.status()
    // The switch as it is now: it may have been turned off while the driver was being checked.
    return this.options.settings().enabled && status.state === 'found' ? status.path : undefined
  }

  /** Counts a call or listing of `threadId`'s turn while it runs; the installer never runs under one. */
  private async using<T>(threadId: string | undefined, work: (path: string) => Promise<T>): Promise<T> {
    this.inFlight += 1
    try {
      if (this.updates.phase() === 'running') throw new Error(`Cua Driver is being updated to ${this.pinned}. Try again in a minute.`)
      const path = await this.ready()
      if (!path) throw new Error(this.unavailable(await this.status()))
      // Only a turn that reached a running driver holds it: a refused call never holds up an install.
      if (threadId) this.usedBy.add(threadId)
      return await work(path)
    } finally {
      this.inFlight -= 1
    }
  }

  private async connect(path: string): Promise<DriverConnection> {
    if (this.connection?.path === path) return await this.connection.ready
    if (this.connection) void this.close()
    const ready = (this.options.connect ?? connectDriver)(path)
    const entry = { path, ready }
    this.connection = entry
    ready.catch(() => { if (this.connection === entry) this.connection = undefined })
    return await ready
  }

  /** The driver's tools (without its own update check) and its own instructions. */
  async listTools(threadId?: string): Promise<{ tools: DriverTool[]; instructions?: string }> {
    return await this.using(threadId, async (path) => {
      const connection = await this.connect(path)
      if (this.tools?.path !== path) this.tools = { path, list: (await connection.listTools()).filter((tool) => !DRIVER_HIDDEN_TOOLS.has(tool.name)) }
      const instructions = connection.instructions()
      return { tools: this.tools.list, ...(instructions ? { instructions } : {}) }
    })
  }

  /** Runs one of the driver's tools. A driver that went away is started again by the next call, never this one. */
  async call(name: string, args: Record<string, unknown>, signal: AbortSignal, threadId?: string): Promise<DriverCallResult> {
    if (DRIVER_HIDDEN_TOOLS.has(name)) throw new Error(`Cua Driver updates with Mousse, which uses version ${this.pinned}; it has no update of its own to check.`)
    return await this.using(threadId, async (path) => {
      const connection = await this.connect(path)
      try {
        return await connection.callTool(name, args, signal)
      } catch (error) {
        if (signal.aborted || !/closed|not connected|EPIPE/i.test(line(error))) throw error
        // Never sent again by itself: the action (a click, typing) may have run before the driver went away. The next
        // call starts the driver again.
        await this.close()
        throw new Error(`Cua Driver stopped during ${name}; it may or may not have run. Check the window, then try again.`)
      }
    })
  }

  /** Why the computer tools can't run now, for the agent. */
  unavailable(status: ComputerUseStatus): string {
    if (!status.enabled) return 'Computer use is off in Settings → Computer use.'
    if (status.state === 'installing') return 'Cua Driver is being installed. Try again in a minute.'
    if (status.state === 'broken') return `Cua Driver didn't start${status.error ? `: ${status.error}` : ''}. Ask the user to check Settings → Computer use.`
    return 'Cua Driver is not installed. Ask the user to install it in Settings → Computer use.'
  }

  /** Looks at the driver a little after the service starts, so a driver older than the pinned version updates early. */
  checkSoon(delayMs = START_CHECK_MS): void {
    if (underTest() || this.startTimer) return
    this.startTimer = setTimeout(() => {
      if (this.options.settings().enabled) void this.status(true).catch(() => undefined)
    }, delayMs)
    this.startTimer.unref?.()
  }

  async close(): Promise<void> {
    const current = this.connection
    this.connection = undefined
    this.tools = undefined
    if (!current) return
    try {
      await (await current.ready).close()
    } catch {
      // It never started, or is gone already.
    }
  }

  /** The profile closes: its driver stops and no longer counts for the computer's installs. */
  async dispose(): Promise<void> {
    if (this.startTimer) clearTimeout(this.startTimer)
    this.startTimer = undefined
    this.leave()
    await this.close()
  }
}
