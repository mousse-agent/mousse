import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_BOT_FORWARDS, type BotLocalForward } from '../../../shared/bots/personal/localServers'
import { PUBLIC_WEB_NOT_READY, SANDBOX_PROXY_PORT, type LocalNetworkEntry } from './mousseRunner'

/**
 * Each bot's own sandbox network on Linux and WSL 2 (docs/plans/bot-sandbox-setting.md, "Local servers"): one network
 * namespace per bot that every held command of Mousse's runner joins (background, secret and Pi commands), so a server
 * one command starts on `127.0.0.1` is reached by the next, and by nothing else on this computer.
 *
 * - A holder keeps it: bubblewrap with a network namespace of its own and nothing else to do (`cat` on a pipe Mousse
 *   holds), ended with Mousse. Without `--dev`, bubblewrap makes one user namespace, which owns the network namespace,
 *   so `nsenter -U -n` can join both (with `--dev` it nests a second one and joining the network is refused).
 * - A command joins it with `nsenter -U -n --preserve-credentials -t <holder>` before its own bubblewrap, which then
 *   makes no network namespace of its own (`bubblewrapArgs`' `shared`).
 * - With the public web, one relay runs in it for the bot (`mousse-sandbox-relay` on the namespace's
 *   `127.0.0.1:3128`, to Mousse's proxy's Unix socket), instead of one per command, which would collide on the port.
 * - A forward the owner opens is Mousse listening on this computer's `127.0.0.1:<port>`, each connection handed to a
 *   Unix socket in a folder of this user's alone, where socat, joined to the namespace, connects it to the server's
 *   port inside.
 *
 * Where `nsenter` is missing or joining fails, there is no shared network: each command keeps a network namespace of
 * its own, as before, and nothing can be opened (`available`).
 */

/** Where `nsenter` (util-linux) is looked for: the system's own folders only, never a command's PATH. */
const NSENTER_PATHS = ['/usr/bin/nsenter', '/bin/nsenter', '/usr/sbin/nsenter', '/sbin/nsenter']

/** `setpriv` (util-linux), which ends the relay and a forward's socat with Mousse even when Mousse is killed. */
const SETPRIV_PATHS = ['/usr/bin/setpriv', '/bin/setpriv', '/usr/sbin/setpriv', '/sbin/setpriv']

/** How long the holder, the relay and a forward's socat may take to start. */
const START_MS = 5_000

export class LocalNetworkError extends Error {
  constructor(readonly code: 'not_running' | 'port_in_use' | 'no_socat' | 'too_many' | 'start_failed' | 'not_found', message: string) {
    super(message)
    this.name = 'LocalNetworkError'
  }
}

interface Forward {
  info: BotLocalForward
  server: Server
  inner: ChildProcess
  sockets: Set<Socket>
  path: string
}

interface Holder {
  child: ChildProcess
  pid: number
  folder: string
  relay?: ChildProcess
  forwards: Map<string, Forward>
  /** Forwards being opened now, counted against the most a bot may have. */
  opening: number
}

export interface BotLocalNetworksOptions {
  platform?: NodeJS.Platform
  /** The bubblewrap the runner starts now, for the holder. */
  bubblewrap(): string | undefined
  /** socat, for forwards (the shipped one, else the system's). */
  socat(): string | undefined
  /** The relay and Mousse's proxy's socket, for the public web (`publicWebRoute`); throws when either is missing. */
  publicWeb(): { relay: string; socket: string }
  /** `nsenter`; by default the system's. */
  nsenter?: string | null
  /** `setpriv`; by default the system's. */
  setpriv?: string | null
  spawn?: typeof nodeSpawn
}

export class BotLocalNetworks {
  private readonly holders = new Map<string, Holder>()
  private readonly starting = new Map<string, Promise<Holder | undefined>>()
  private readonly relays = new Map<string, Promise<void>>()
  /**
   * Each bot's count of stops (`stop`, `stopRelay`): a start that awaited across one is stale, since a tighter setting
   * came in meanwhile, and what it started ends.
   */
  private readonly epochs = new Map<string, number>()
  /** Why the bot's public web relay last failed to start, until one starts: its commands then had networks of their own. */
  private readonly relayFailures = new Map<string, string>()
  /** Joining a holder failed here once: no shared network until Mousse starts again. */
  private broken: string | undefined
  private readonly spawn: typeof nodeSpawn

  constructor(private readonly options: BotLocalNetworksOptions) {
    this.spawn = options.spawn ?? nodeSpawn
  }

  private nsenter(): string | undefined {
    if (this.options.nsenter !== undefined) return this.options.nsenter ?? undefined
    return NSENTER_PATHS.find((path) => existsSync(path))
  }

  /** Whether a bot can have a sandbox network of its own here; undefined when it can, else why not. */
  unavailable(): string | undefined {
    if ((this.options.platform ?? process.platform) !== 'linux') return 'Only Linux and WSL 2 give a bot a network of its own.'
    if (this.broken) return this.broken
    if (!this.nsenter()) return "This computer has no nsenter (util-linux), which a shared sandbox network needs."
    return undefined
  }

  private setpriv(): string | undefined {
    if (this.options.setpriv !== undefined) return this.options.setpriv ?? undefined
    return SETPRIV_PATHS.find((path) => existsSync(path))
  }

  /** A program run joined to the bot's network, ended with Mousse where `setpriv` is there. */
  private joined(pid: number, program: string, args: string[]): { program: string; args: string[] } {
    const enter = [...this.entryOf(pid).enter.slice(1), program, ...args]
    const setpriv = this.setpriv()
    return setpriv ? { program: setpriv, args: ['--pdeathsig', 'KILL', '--', this.nsenter()!, ...enter] } : { program: this.nsenter()!, args: enter }
  }

  private epoch(botId: string): number {
    return this.epochs.get(botId) ?? 0
  }

  private bump(botId: string): void {
    this.epochs.set(botId, this.epoch(botId) + 1)
  }

  /** Bots whose network runs or starts now. */
  bots(): string[] {
    return [...new Set([...this.holders.keys(), ...this.starting.keys()])]
  }

  /** Why the bot's commands last got networks of their own instead of its shared one, until that holds again. */
  problem(botId: string): string | undefined {
    return this.relayFailures.get(botId)
  }

  private entryOf(pid: number): LocalNetworkEntry {
    return { enter: [this.nsenter()!, '-U', '-n', '--preserve-credentials', '-t', String(pid), '--'] }
  }

  /**
   * The bot's network, started on first need, for a held command with `network`: what the command runs under to join it.
   * Undefined where there is none (`unavailable`): the command then gets a network namespace of its own. With the
   * public web, its relay runs before this returns; one that can't start throws `PUBLIC_WEB_NOT_READY`.
   */
  async ensure(botId: string, network: 'blocked' | 'public'): Promise<LocalNetworkEntry | undefined> {
    if (this.unavailable()) return undefined
    const epoch = this.epoch(botId)
    const holder = await this.holderOf(botId)
    if (!holder || this.epoch(botId) !== epoch) return undefined
    if (network === 'public') {
      try {
        await this.ensureRelay(botId, holder)
      } catch (error) {
        if (this.epoch(botId) === epoch) this.relayFailures.set(botId, `The public web relay could not start, so its commands each got a network of their own: ${error instanceof Error ? error.message : String(error)}`.slice(0, 2_000))
        throw error
      }
      this.relayFailures.delete(botId)
      if (this.epoch(botId) !== epoch) return undefined
    }
    return this.entryOf(holder.pid)
  }

  /** What a command runs under to join the bot's network now, without starting it; undefined when it isn't running. */
  entryNow(botId: string): LocalNetworkEntry | undefined {
    const holder = this.holders.get(botId)
    return holder && alive(holder.child) ? this.entryOf(holder.pid) : undefined
  }

  /** Whether the bot's network runs now. */
  running(botId: string): boolean {
    return this.entryNow(botId) !== undefined
  }

  private holderOf(botId: string): Promise<Holder | undefined> {
    const held = this.holders.get(botId)
    if (held && alive(held.child)) return Promise.resolve(held)
    if (held) this.stop(botId)
    const running = this.starting.get(botId)
    if (running) return running
    const start: Promise<Holder | undefined> = this.startHolder(botId, this.epoch(botId)).finally(() => {
      if (this.starting.get(botId) === start) this.starting.delete(botId)
    })
    this.starting.set(botId, start)
    return start
  }

  private async startHolder(botId: string, epoch: number): Promise<Holder | undefined> {
    const bwrap = this.options.bubblewrap()
    if (!bwrap) return undefined
    const child = this.spawn(bwrap, ['--unshare-net', '--die-with-parent', '--ro-bind', '/', '/', '--info-fd', '3', '--', 'cat'], { stdio: ['pipe', 'ignore', 'pipe', 'pipe'] })
    let pid: number
    try {
      pid = await childPid(child)
    } catch (error) {
      child.kill('SIGKILL')
      // bubblewrap itself can't start here: no shared network; each command's own start reports why.
      this.broken = `The sandbox network could not start: ${error instanceof Error ? error.message : String(error)}`.slice(0, 2_000)
      return undefined
    }
    // Joining is tried once: a kernel or policy that refuses it gives no shared network, and commands keep their own.
    const joined = await runToEnd(this.spawn, this.nsenter()!, [...this.entryOf(pid).enter.slice(1), 'true'])
    if (joined.code !== 0) {
      child.kill('SIGKILL')
      this.broken = `Joining the sandbox network is refused here${joined.output ? `: ${joined.output.trim().split('\n')[0]}` : ''}.`.slice(0, 2_000)
      return undefined
    }
    // Stopped while it started (a tighter setting, a pause): it ends here.
    if (this.epoch(botId) !== epoch || !alive(child)) {
      child.kill('SIGKILL')
      return undefined
    }
    const holder: Holder = { child, pid, folder: mkdtempSync(join(tmpdir(), 'mousse-servers-')), forwards: new Map(), opening: 0 }
    child.once('exit', () => {
      if (this.holders.get(botId) === holder) this.stop(botId)
    })
    this.holders.set(botId, holder)
    return holder
  }

  private ensureRelay(botId: string, holder: Holder): Promise<void> {
    if (holder.relay && alive(holder.relay)) return Promise.resolve()
    const running = this.relays.get(botId)
    if (running) return running
    const epoch = this.epoch(botId)
    const start: Promise<void> = (async () => {
      let route: { relay: string; socket: string }
      try {
        route = this.options.publicWeb()
      } catch (error) {
        throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { code: PUBLIC_WEB_NOT_READY })
      }
      // The relay listens before it starts its command: "ready" means connections are taken.
      const run = this.joined(holder.pid, route.relay, ['--listen', String(SANDBOX_PROXY_PORT), '--socket', route.socket, '--', '/bin/sh', '-c', 'echo ready; exec cat'])
      const relay = this.spawn(run.program, run.args, { stdio: ['pipe', 'pipe', 'pipe'] })
      try {
        await readyLine(relay)
      } catch (error) {
        relay.kill('SIGKILL')
        throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { code: PUBLIC_WEB_NOT_READY })
      }
      // The network stopped, or stopped being the public web, while it started: it ends here.
      if (this.epoch(botId) !== epoch || this.holders.get(botId) !== holder) {
        relay.kill('SIGKILL')
        throw Object.assign(new Error('The sandbox changed while it started.'), { code: PUBLIC_WEB_NOT_READY })
      }
      holder.relay = relay
    })().finally(() => {
      if (this.relays.get(botId) === start) this.relays.delete(botId)
    })
    this.relays.set(botId, start)
    return start
  }

  /** Stops the public web's relay, when the network is no longer the public web. */
  stopRelay(botId: string): void {
    this.bump(botId)
    this.relays.delete(botId)
    this.relayFailures.delete(botId)
    const holder = this.holders.get(botId)
    holder?.relay?.kill('SIGKILL')
    if (holder) delete holder.relay
  }

  /** The forwards open now, oldest first. */
  forwards(botId: string): BotLocalForward[] {
    return [...(this.holders.get(botId)?.forwards.values() ?? [])].map((forward) => ({ ...forward.info }))
  }

  /**
   * Opens `port` inside the bot's network on this computer's `127.0.0.1`: at `to`, or at a free port Mousse picks
   * (`browser`). Refused when the bot's network isn't running, socat is missing, the port here is taken, or the bot
   * has the most forwards already.
   */
  async open(botId: string, port: number, to: 'browser' | number, revision: number): Promise<BotLocalForward> {
    const holder = this.holders.get(botId)
    if (!holder || !alive(holder.child)) throw new LocalNetworkError('not_running', 'Nothing runs in its sandbox now: start the server first.')
    if (holder.forwards.size + holder.opening >= MAX_BOT_FORWARDS) throw new LocalNetworkError('too_many', `A bot has at most ${MAX_BOT_FORWARDS} open. Remove one first.`)
    const socat = this.options.socat()
    if (!socat) throw new LocalNetworkError('no_socat', 'This computer has no socat, which opening a server needs.')
    holder.opening++
    try {
      return await this.openIn(botId, holder, socat, port, to, revision)
    } finally {
      holder.opening--
    }
  }

  private async openIn(botId: string, holder: Holder, socat: string, port: number, to: 'browser' | number, revision: number): Promise<BotLocalForward> {
    const epoch = this.epoch(botId)
    const id = randomUUID()
    const path = join(holder.folder, `${id.slice(0, 8)}.sock`)
    const run = this.joined(holder.pid, socat, [`UNIX-LISTEN:${path},fork,mode=600`, `TCP:127.0.0.1:${port}`])
    const inner = this.spawn(run.program, run.args, { stdio: ['ignore', 'ignore', 'pipe'] })
    try {
      await socketReady(path, inner)
    } catch (error) {
      inner.kill('SIGKILL')
      throw new LocalNetworkError('start_failed', `It could not be opened: ${error instanceof Error ? error.message : String(error)}`)
    }
    const sockets = new Set<Socket>()
    const server = createServer((client) => {
      const upstream = connect(path)
      sockets.add(client)
      sockets.add(upstream)
      const end = () => {
        client.destroy()
        upstream.destroy()
        sockets.delete(client)
        sockets.delete(upstream)
      }
      client.on('error', end).on('close', end)
      upstream.on('error', end).on('close', end)
      client.pipe(upstream)
      upstream.pipe(client)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen({ host: '127.0.0.1', port: to === 'browser' ? 0 : to, exclusive: true }, () => resolve())
      })
    } catch (error) {
      inner.kill('SIGKILL')
      rmSync(path, { force: true })
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EADDRINUSE') throw new LocalNetworkError('port_in_use', `Port ${to} is in use on this computer. Choose another.`)
      throw new LocalNetworkError('start_failed', `It could not be opened: ${code ?? (error instanceof Error ? error.message : String(error))}`)
    }
    // The network stopped while it opened: nothing stays open.
    if (this.epoch(botId) !== epoch || this.holders.get(botId) !== holder || !alive(inner)) {
      server.close()
      inner.kill('SIGKILL')
      rmSync(path, { force: true })
      throw new LocalNetworkError('not_running', 'The sandbox changed while it opened. Ask again.')
    }
    const address = server.address()
    const hostPort = address && typeof address === 'object' ? address.port : Number(to)
    const info: BotLocalForward = { id, port, hostPort, browser: to === 'browser', revision }
    const forward: Forward = { info, server, inner, sockets, path }
    // socat ending (the bot's network gone) closes the forward with it.
    inner.once('exit', () => this.close(botId, id))
    holder.forwards.set(id, forward)
    return { ...info }
  }

  /** Closes one forward: nothing listens on its port here any more, and its open connections end. */
  close(botId: string, id: string): boolean {
    const holder = this.holders.get(botId)
    const forward = holder?.forwards.get(id)
    if (!holder || !forward) return false
    holder.forwards.delete(id)
    forward.server.close()
    for (const socket of forward.sockets) socket.destroy()
    forward.inner.kill('SIGKILL')
    rmSync(forward.path, { force: true })
    return true
  }

  /** Closes every forward of the bot. */
  closeAll(botId: string): number {
    let closed = 0
    for (const forward of this.forwards(botId)) if (this.close(botId, forward.id)) closed++
    return closed
  }

  /** Ends the bot's network: its forwards, its relay and its holder. Commands still in it keep it until they end. */
  stop(botId: string): void {
    this.bump(botId)
    this.starting.delete(botId)
    this.relays.delete(botId)
    this.relayFailures.delete(botId)
    const holder = this.holders.get(botId)
    if (!holder) return
    this.closeAll(botId)
    this.holders.delete(botId)
    holder.relay?.kill('SIGKILL')
    holder.child.kill('SIGKILL')
    rmSync(holder.folder, { recursive: true, force: true })
  }

  /** Ends every bot's network (Mousse stopping). */
  stopAll(): void {
    for (const botId of this.bots()) this.stop(botId)
  }
}

function alive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null
}

/** The process inside the holder, from bubblewrap's `--info-fd` (its `child-pid`, as this computer numbers it). */
function childPid(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    let info = ''
    let errors = ''
    const timer = setTimeout(() => finish(new Error('it took too long')), START_MS)
    const finish = (error?: Error, pid?: number) => {
      clearTimeout(timer)
      child.stdio[3]?.removeAllListeners('data')
      child.removeListener('exit', onExit)
      if (pid !== undefined) resolve(pid)
      else reject(error ?? new Error('it ended'))
    }
    const onExit = () => finish(new Error(errors.trim().split('\n')[0] || 'it ended'))
    child.stderr?.on('data', (data: Buffer) => { if (errors.length < 2_000) errors += data.toString('utf8') })
    child.stdio[3]?.on('data', (data: Buffer) => {
      info += data.toString('utf8')
      const match = /"child-pid"\s*:\s*(\d+)/.exec(info)
      if (match) finish(undefined, Number(match[1]))
    })
    child.once('exit', onExit)
    child.once('error', (error) => finish(error))
  })
}

/** Runs a program to its end: its exit code and what it printed. */
function runToEnd(spawn: typeof nodeSpawn, program: string, args: string[]): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    let output = ''
    const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => child.kill('SIGKILL'), START_MS)
    child.stdout?.on('data', (data: Buffer) => { output += data.toString('utf8') })
    child.stderr?.on('data', (data: Buffer) => { output += data.toString('utf8') })
    child.once('error', (error) => { clearTimeout(timer); resolve({ code: null, output: error.message }) })
    child.once('close', (code) => { clearTimeout(timer); resolve({ code, output }) })
  })
}

/** Waits for the relay's "ready" (it listens before it starts its command). */
function readyLine(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    let out = ''
    let errors = ''
    const timer = setTimeout(() => reject(new Error('The relay took too long to start.')), START_MS)
    child.stdout?.on('data', (data: Buffer) => {
      out += data.toString('utf8')
      if (out.includes('ready')) {
        clearTimeout(timer)
        child.stdout?.removeAllListeners('data')
        child.stdout?.resume()
        resolve()
      }
    })
    child.stderr?.on('data', (data: Buffer) => { if (errors.length < 2_000) errors += data.toString('utf8') })
    child.once('exit', () => { clearTimeout(timer); reject(new Error(errors.trim().split('\n')[0] || 'The relay ended.')) })
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
  })
}

/** Waits until socat listens on `path` (the socket is there), or fails with what it printed. */
function socketReady(path: string, child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    let errors = ''
    const started = Date.now()
    child.stderr?.on('data', (data: Buffer) => { if (errors.length < 2_000) errors += data.toString('utf8') })
    const ended = () => reject(new Error(errors.trim().split('\n').at(-1) || 'socat ended'))
    child.once('exit', ended)
    child.once('error', (error) => reject(error))
    const look = () => {
      try {
        if (statSync(path).isSocket()) {
          child.removeListener('exit', ended)
          resolve()
          return
        }
      } catch {
        // Not there yet.
      }
      if (Date.now() - started > START_MS) reject(new Error('socat took too long to start'))
      else setTimeout(look, 20)
    }
    look()
  })
}
