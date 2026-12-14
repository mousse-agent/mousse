import { EventEmitter } from 'events'
import { v4 as uuidv4 } from 'uuid'
import { resolve } from 'path'
import * as pty from 'node-pty'
import { WorkerHandle } from './WorkerHandle'
import { countLineBreaks } from './terminalText'
import { terminalOwnerBot } from '../../shared/bots/personal/terminal'
import {
  ProcessLifecycleController,
  createDefaultProcessTreeSignaler,
  isOwnedPidAlive,
  type ProcessShutdownOptions,
  type TerminalProcessLifecycleOptions
} from './processLifecycle'

export {
  ProcessAdmissionError,
  ProcessShutdownError,
  type ProcessShutdownOptions
} from './processLifecycle'

/** Cap in-memory scrollback per PTY so long-running shells cannot grow without bound. */
export const MAX_PTY_SCROLLBACK_CHARS = 256_000
/** Bounded ring of sequenced output chunks for reconnect replay. */
export const MAX_PTY_OUTPUT_RING = 2_000
/**
 * Terminals that ended stay readable for a while (`terminal_read`), so "why did my build fail?" works after the shell
 * exited: the last few per thread and in all, each with the end of its output, for a few hours.
 */
export const MAX_EXITED_PER_THREAD = 4
export const MAX_EXITED_TERMINALS = 16
export const EXITED_KEEP_MS = 3 * 60 * 60 * 1000
export const EXITED_SCROLLBACK_CHARS = 128_000

export type PtySpawnFn = typeof pty.spawn

export interface PtyManagerOptions extends TerminalProcessLifecycleOptions {
  /** Test-only PTY spawn injection. Production leaves this unset. */
  spawnPty?: PtySpawnFn
}

export interface PtySession {
  id: string
  agentId: string
  threadId: string
  pty: pty.IPty
  /** Monotonic per-PTY output sequence (starts at 0; first chunk is 1). */
  sequence: number
  /** Interrupted after daemon restart (process not reattachable). */
  interrupted: boolean
  handle: WorkerHandle
  /** The quick action that opened it (`PtyCreateOptions.label`); agents see it as the terminal's title. */
  label?: string
  /** The command it was started with, when it was not a plain shell. */
  command?: string
  /** The shell program. */
  shell: string
  /** The folder it started in. */
  cwd: string
  startedAt: number
  lastOutputAt?: number
  /** Its width now, where long lines wrap. */
  columns: number
}

export interface PtyCreateOptions {
  env?: Record<string, string>
  shellArgs?: string[]
  threadId?: string
  ownership?: { assert(): void; heartbeat(): void; settled(): Promise<void> }
  /** The quick action that opened the terminal, told to agents with what runs in it (`RunningRegistry`). */
  label?: string
}

/** One of a thread's terminals as an agent sees it (`terminal_read`). Never anything that writes to it. */
export interface TerminalInfo {
  ptyId: string
  threadId: string
  title?: string
  command?: string
  shell: string
  /** The program in the foreground now (the shell itself when nothing else runs), where the platform says. */
  foreground?: string
  cwd: string
  status: 'running' | 'exited'
  exitCode?: number | null
  signal?: string | null
  /** It ended because it was closed or stopped (the tab closed, the thread stopped), not by itself. */
  stopped?: true
  startedAt: number
  exitedAt?: number
  lastOutputAt?: number
}

interface ExitedTerminal {
  info: TerminalInfo
  scrollback: string
  droppedLines: number
  columns: number
}

export type TerminalSendSink = (channel: string, data: unknown) => void

export type PtyLookupResult =
  | { alive: true; ptyId: string; agentId: string; threadId: string; sequence: number }
  | { alive: false; ptyId: string; interrupted?: boolean }

export interface PtyOutputChunk {
  sequence: number
  data: string
}

export interface InjectedPtyTransport {
  handle: WorkerHandle
  pid?: number
  signal?: (force: boolean) => void
}

export function appendBoundedScrollback(
  existing: string,
  chunk: string,
  maxChars = MAX_PTY_SCROLLBACK_CHARS
): string {
  const next = existing + chunk
  if (next.length <= maxChars) return next
  return next.slice(next.length - maxChars)
}

export class PtyManager extends EventEmitter {
  private sessions = new Map<string, PtySession>()
  private ownedTaskTerminals = new Map<string, { assert(): void; drain: Promise<void> }>()
  private stopping = new Map<string, Promise<void>>()
  private scrollbacks = new Map<string, string>()
  /** Per-PTY sequenced output ring for reconnect. */
  private outputRings = new Map<string, PtyOutputChunk[]>()
  /** How many lines each terminal printed before the start of its kept scrollback. */
  private droppedLines = new Map<string, number>()
  /** Terminals that ended, newest last (`MAX_EXITED_*`). */
  private exited: ExitedTerminal[] = []
  /** Terminals of a thread that is going away: they are not kept when they end. */
  private forgetOnExit = new Set<string>()
  private sendSink: TerminalSendSink | null = null
  /** Capability: optional UI focus intent (daemon never holds BrowserWindow). */
  private focusIntentFn: (() => void) | null = null
  private readonly lifecycle: ProcessLifecycleController
  private readonly spawnPty: PtySpawnFn

  constructor(options: PtyManagerOptions = {}) {
    super()
    this.lifecycle = new ProcessLifecycleController(
      'pty',
      options.treeSignaler ?? createDefaultProcessTreeSignaler()
    )
    this.spawnPty = options.spawnPty ?? pty.spawn
  }

  setSendSink(sink: TerminalSendSink): void {
    this.sendSink = sink
  }

  beginShutdown(): void {
    this.lifecycle.beginShutdown()
  }

  getActiveCount(): number {
    return this.lifecycle.getActiveCount()
  }

  async shutdown(options?: ProcessShutdownOptions): Promise<void> {
    await this.lifecycle.shutdown(options)
    await Promise.all([...this.ownedTaskTerminals.values()].map((owner) => owner.drain))
  }

  /** @deprecated Prefer setFocusIntent — daemon emits intent, UI decides. */
  setFocusWindow(fn: () => void): void {
    this.focusIntentFn = fn
  }

  setFocusIntent(fn: () => void): void {
    this.focusIntentFn = fn
  }

  focusWindow(): void {
    this.focusIntentFn?.()
    this.emit('focus-intent', {})
  }

  private emitToSink(channel: string, data: unknown): void {
    this.sendSink?.(channel, data)
  }

  create(
    agentId: string,
    cwd: string,
    command?: string,
    options: PtyCreateOptions = {}
  ): string {
    this.lifecycle.assertAdmits('create')
    const ptyId = uuidv4()
    const threadId = options.threadId ?? '__unbound__'
    const resolvedCwd = resolve(cwd || process.env.HOME || process.cwd())
    const shell = process.platform === 'win32' ? 'powershell.exe' : process.env.SHELL || 'bash'
    const shellArgs =
      options.shellArgs ??
      (process.platform === 'win32'
        ? [
            '-NoLogo',
            '-NoExit',
            '-Command',
            command
              ? `Set-Location -LiteralPath '${resolvedCwd.replace(/'/g, "''")}'; ${command}`
              : `Set-Location -LiteralPath '${resolvedCwd.replace(/'/g, "''")}'`
          ]
        : command
          ? ['-c', `cd "${resolvedCwd}" && ${command}; exec $SHELL`]
          : [])

    // Interactive Bash ignores SIGTERM. Hang up plain shells, but let commands
    // and custom shell invocations finish their SIGTERM cleanup.
    const closeSignal = shellArgs.length === 0 ? 'SIGHUP' : 'SIGTERM'
    const instance = this.spawnPty(shell, shellArgs, {
      name: 'xterm-256color',
      cols: 120,
      rows: 30,
      cwd: resolvedCwd,
      env: { ...process.env, ...(options.env ?? {}) } as Record<string, string>
    })

    const handle = new WorkerHandle(ptyId, agentId, 'pty')
    const session: PtySession = {
      id: ptyId,
      agentId,
      threadId,
      pty: instance,
      sequence: 0,
      interrupted: false,
      handle,
      ...(options.label ? { label: options.label } : {}),
      ...(command ? { command } : {}),
      shell,
      cwd: resolvedCwd,
      startedAt: Date.now(),
      columns: 120
    }
    this.sessions.set(ptyId, session)
    this.scrollbacks.set(ptyId, '')
    this.droppedLines.set(ptyId, 0)
    this.outputRings.set(ptyId, [])
    this.lifecycle.track({
      id: ptyId,
      agentId,
      kind: 'pty',
      pid: isRecordablePid(instance.pid) ? instance.pid : undefined,
      handle,
      signaled: false,
      signalLocal: (force) => {
        // ConPTY kill terminates the console host first and can orphan its tree
        // before taskkill /T captures descendants. The owned tree signal is the
        // authoritative Windows termination operation.
        if (process.platform === 'win32' && isRecordablePid(instance.pid)) return
        if (isRecordablePid(instance.pid) && !isOwnedPidAlive(instance.pid)) return
        try {
          if (process.platform === 'win32') instance.kill()
          else instance.kill(force ? 'SIGKILL' : closeSignal)
        } catch {
          /* already exited */
        }
      }
    })

    instance.onData((data) => {
      const existing = this.scrollbacks.get(ptyId) || ''
      const overflow = existing.length + data.length - MAX_PTY_SCROLLBACK_CHARS
      if (overflow > 0) {
        const dropped = overflow >= existing.length ? existing + data.slice(0, overflow - existing.length) : existing.slice(0, overflow)
        this.droppedLines.set(ptyId, (this.droppedLines.get(ptyId) ?? 0) + countLineBreaks(dropped))
      }
      this.scrollbacks.set(ptyId, appendBoundedScrollback(existing, data))
      session.lastOutputAt = Date.now()
      session.sequence += 1
      const chunk: PtyOutputChunk = { sequence: session.sequence, data }
      const ring = this.outputRings.get(ptyId) ?? []
      ring.push(chunk)
      while (ring.length > MAX_PTY_OUTPUT_RING) ring.shift()
      this.outputRings.set(ptyId, ring)
      this.emit('data', { ptyId, data, sequence: session.sequence, threadId, agentId })
      this.emitToSink('pty:data', {
        ptyId,
        data,
        sequence: session.sequence,
        threadId,
        agentId
      })
    })

    instance.onExit(({ exitCode, signal }) => {
      const normalizedSignal = signal === undefined || signal === null ? null : String(signal)
      const exit = session.handle.recordExit(exitCode, normalizedSignal)
      // node-pty does not expose a later stdio/handle close; onExit is the close observation.
      session.handle.recordClose()
      this.keepExited(session, exitCode, normalizedSignal)
      this.sessions.delete(ptyId)
      this.scrollbacks.delete(ptyId)
      this.droppedLines.delete(ptyId)
      this.outputRings.delete(ptyId)
      this.lifecycle.untrackIfSettled(ptyId)
      const payload = { ptyId, agentId, threadId, exitCode, signal: normalizedSignal, exit }
      this.emit('exit', payload)
      this.emitToSink('pty:exit', payload)
    })

    if (options.ownership) {
      const ownership = options.ownership
      const heartbeat = setInterval(() => {
        try { ownership.assert(); ownership.heartbeat() } catch { this.lifecycle.signalWorker(ptyId, false) }
      }, 2_000)
      heartbeat.unref()
      const drain = (async () => {
        await handle.waitForExit(); await handle.waitForClose()
        const started = Date.now()
        while (this.lifecycle.snapshotRemaining().some((entry) => entry.id === ptyId)) {
          if (Date.now() - started > 5_000) this.lifecycle.signalWorker(ptyId, true)
          await new Promise((done) => setTimeout(done, 25))
        }
        try { await ownership.settled() }
        finally { clearInterval(heartbeat); this.ownedTaskTerminals.delete(ptyId) }
      })()
      this.ownedTaskTerminals.set(ptyId, { assert: ownership.assert, drain })
      void drain.catch((error) => this.emit('ownership-error', { ptyId, threadId, error: String(error) }))
    }
    this.emit('created', { ptyId, agentId, threadId })
    return ptyId
  }

  /**
   * Test-only: own a handle/transport without opening a PTY.
   * Distinguishes deterministic timeout/error cases from real process evidence.
   */
  adoptTransportForTests(transport: InjectedPtyTransport): string {
    this.lifecycle.assertAdmits('create')
    const { handle } = transport
    this.lifecycle.track({
      id: handle.id,
      agentId: handle.agentId,
      kind: 'pty',
      pid: transport.pid,
      handle,
      signaled: false,
      signalLocal: transport.signal
    })
    return handle.id
  }

  write(ptyId: string, data: string): void {
    if (this.stopping.has(ptyId)) throw new Error('Terminal is stopping')
    this.ownedTaskTerminals.get(ptyId)?.assert()
    this.lifecycle.assertAdmits('write')
    const session = this.sessions.get(ptyId)
    session?.pty.write(data)
  }

  has(ptyId: string): boolean {
    return this.sessions.has(ptyId)
  }

  isAlive(ptyId: string): boolean {
    return this.sessions.has(ptyId)
  }

  getHandle(ptyId: string): WorkerHandle | undefined {
    return this.sessions.get(ptyId)?.handle
  }

  lookup(ptyId: string): PtyLookupResult {
    const session = this.sessions.get(ptyId)
    if (!session) {
      return { alive: false, ptyId }
    }
    return {
      alive: true,
      ptyId: session.id,
      agentId: session.agentId,
      threadId: session.threadId,
      sequence: session.sequence
    }
  }

  resize(ptyId: string, cols: number, rows: number): void {
    this.lifecycle.assertAdmits('resize')
    const session = this.sessions.get(ptyId)
    session?.pty.resize(cols, rows)
    if (session) session.columns = cols
  }

  kill(ptyId: string): void {
    if (this.stopping.has(ptyId)) return
    const drain = this.lifecycle.stopWorker(ptyId).then(async () => {
      await this.ownedTaskTerminals.get(ptyId)?.drain
    })
    this.stopping.set(ptyId, drain)
    void drain.then(() => {
      this.stopping.delete(ptyId)
      this.scrollbacks.delete(ptyId)
      this.outputRings.delete(ptyId)
    }, (error) => {
      // Keep the physical task lease and actual transport ownership on failure.
      // A later stop request can retry; do not manufacture an exit observation.
      this.stopping.delete(ptyId)
      this.emit('termination-error', { ptyId, error: String(error) })
    })
  }

  async killAndWait(ptyId: string): Promise<void> {
    this.kill(ptyId)
    await this.stopping.get(ptyId)
  }

  killByAgentId(agentId: string): void {
    for (const [ptyId, session] of [...this.sessions]) {
      if (session.agentId === agentId) {
        this.kill(ptyId)
      }
    }
  }

  /** Kill only PTYs for one thread — never global killAll on selection. The thread is going: none of them is kept. */
  killByThreadId(threadId: string): void {
    this.exited = this.exited.filter((entry) => entry.info.threadId !== threadId)
    for (const [ptyId, session] of [...this.sessions]) {
      if (session.threadId === threadId) {
        this.forgetOnExit.add(ptyId)
        this.kill(ptyId)
      }
    }
  }

  /** Keeps an ended terminal readable for a while (`MAX_EXITED_*`, `EXITED_KEEP_MS`). */
  private keepExited(session: PtySession, exitCode: number, signal: string | null): void {
    const forget = this.forgetOnExit.delete(session.id)
    // Kept for a thread's agents (`terminal_read`): a terminal of no thread, or a bot's, has none to read it.
    if (forget || session.threadId === '__unbound__' || terminalOwnerBot(session.threadId) !== undefined) return
    const scrollback = this.scrollbacks.get(session.id) ?? ''
    const kept = scrollback.length > EXITED_SCROLLBACK_CHARS ? scrollback.slice(-EXITED_SCROLLBACK_CHARS) : scrollback
    const droppedLines = (this.droppedLines.get(session.id) ?? 0) + countLineBreaks(scrollback.slice(0, scrollback.length - kept.length))
    this.exited.push({
      info: {
        ...this.describe(session),
        status: 'exited',
        exitCode,
        // node-pty reports signal 0 for an exit no signal caused.
        signal: signal === '0' ? null : signal,
        ...(this.stopping.has(session.id) ? { stopped: true as const } : {}),
        exitedAt: Date.now()
      },
      scrollback: kept,
      droppedLines,
      columns: session.columns
    })
    this.pruneExited()
  }

  private pruneExited(): void {
    const now = Date.now()
    this.exited = this.exited.filter((entry) => now - (entry.info.exitedAt ?? 0) < EXITED_KEEP_MS)
    const perThread = new Map<string, number>()
    for (let index = this.exited.length - 1; index >= 0; index--) {
      const threadId = this.exited[index].info.threadId
      const count = (perThread.get(threadId) ?? 0) + 1
      perThread.set(threadId, count)
      if (count > MAX_EXITED_PER_THREAD) this.exited.splice(index, 1)
    }
    if (this.exited.length > MAX_EXITED_TERMINALS) this.exited.splice(0, this.exited.length - MAX_EXITED_TERMINALS)
  }

  private describe(session: PtySession): TerminalInfo {
    let foreground: string | undefined
    try {
      // node-pty reads the terminal's foreground process name (Linux and macOS); Windows reports the shell.
      const name = session.pty.process
      if (typeof name === 'string' && name.trim()) foreground = name.trim().slice(0, 200)
    } catch {
      // Not readable now.
    }
    return {
      ptyId: session.id,
      threadId: session.threadId,
      ...(session.label ? { title: session.label } : {}),
      ...(session.command ? { command: session.command } : {}),
      shell: session.shell,
      ...(foreground ? { foreground } : {}),
      cwd: session.cwd,
      status: 'running',
      startedAt: session.startedAt,
      ...(session.lastOutputAt ? { lastOutputAt: session.lastOutputAt } : {})
    }
  }

  /**
   * A thread's terminals for an agent to read, running ones first, each in the order it was opened. Reads memory only:
   * no lease, no write, nothing that waits on the terminal or on a turn.
   */
  terminalsOf(threadId: string): TerminalInfo[] {
    this.pruneExited()
    const running = [...this.sessions.values()].filter((session) => session.threadId === threadId).map((session) => this.describe(session))
    const ended = this.exited.filter((entry) => entry.info.threadId === threadId).map((entry) => entry.info)
    return [...running.sort((a, b) => a.startedAt - b.startedAt), ...ended.sort((a, b) => a.startedAt - b.startedAt)]
  }

  /** A terminal's kept output (running, or ended and still kept) and how many lines came before it; undefined when gone. */
  terminalOutput(ptyId: string): { scrollback: string; droppedLines: number; columns: number } | undefined {
    const session = this.sessions.get(ptyId)
    if (session) return { scrollback: this.scrollbacks.get(ptyId) ?? '', droppedLines: this.droppedLines.get(ptyId) ?? 0, columns: session.columns }
    const ended = this.exited.find((entry) => entry.info.ptyId === ptyId)
    return ended ? { scrollback: ended.scrollback, droppedLines: ended.droppedLines, columns: ended.columns } : undefined
  }

  /**
   * @deprecated Phase 4: do not use on thread switch. Prefer killByThreadId for deletion only.
   */
  killAll(): void {
    for (const ptyId of [...this.sessions.keys()]) {
      this.kill(ptyId)
    }
    this.scrollbacks.clear()
    this.outputRings.clear()
  }

  /**
   * One owner's terminals (a thread's, or a bot's by `botTerminalOwner`), or with none named every terminal of a thread
   * or of no thread. A bot's terminals are listed only by their own owner: they are no thread's.
   */
  list(threadId?: string): Array<{
    ptyId: string
    agentId: string
    threadId: string
    sequence: number
  }> {
    return Array.from(this.sessions.values())
      .filter((s) => (threadId ? s.threadId === threadId : terminalOwnerBot(s.threadId) === undefined))
      .map((s) => ({
        ptyId: s.id,
        agentId: s.agentId,
        threadId: s.threadId,
        sequence: s.sequence
      }))
  }

  /** The live terminals with their shell's pid, folder and quick action, for the running list (`RunningRegistry`). */
  runningTerminals(): Array<{ ptyId: string; pid?: number; threadId: string; cwd: string; label?: string }> {
    return Array.from(this.sessions.values()).map((s) => ({
      ptyId: s.id,
      ...(isRecordablePid(s.pty.pid) ? { pid: s.pty.pid } : {}),
      threadId: s.threadId,
      cwd: s.cwd,
      ...(s.label ? { label: s.label } : {})
    }))
  }

  /** How many terminals are open, a bot's included (for diagnostics). */
  count(): number {
    return this.sessions.size
  }

  getScrollbacks(threadId?: string): Record<string, string> {
    // A bot's terminals are no thread's: only a call that names their owner reads them.
    if (!threadId) return Object.fromEntries([...this.scrollbacks].filter(([ptyId]) => terminalOwnerBot(this.sessions.get(ptyId)?.threadId ?? '') === undefined))
    const out: Record<string, string> = {}
    for (const [ptyId, session] of this.sessions) {
      if (session.threadId === threadId) {
        out[ptyId] = this.scrollbacks.get(ptyId) ?? ''
      }
    }
    // Also include pure scrollback-only (dead) entries if tagged — keep full map keys that match live sessions.
    return out
  }

  getScrollback(ptyId: string): string {
    return this.scrollbacks.get(ptyId) ?? ''
  }

  /**
   * Output chunks with sequence > afterSequence, for reconnect without silent loss.
   */
  getOutputSince(ptyId: string, afterSequence: number): {
    sequence: number
    gap: boolean
    chunks: PtyOutputChunk[]
    scrollback: string
  } {
    this.lifecycle.assertAdmits('getOutputSince')
    const session = this.sessions.get(ptyId)
    const ring = this.outputRings.get(ptyId) ?? []
    const currentSeq = session?.sequence ?? ring[ring.length - 1]?.sequence ?? 0
    if (ring.length === 0) {
      return {
        sequence: currentSeq,
        gap: false,
        chunks: [],
        scrollback: this.scrollbacks.get(ptyId) ?? ''
      }
    }
    const oldest = ring[0].sequence
    const gap = afterSequence < oldest - 1
    return {
      sequence: currentSeq,
      gap,
      chunks: ring.filter((c) => c.sequence > afterSequence),
      scrollback: this.scrollbacks.get(ptyId) ?? ''
    }
  }

  loadScrollbacks(data: Record<string, string>): void {
    this.lifecycle.assertAdmits('loadScrollbacks')
    // Merge rather than replace — multi-thread must not wipe other threads' buffers.
    for (const [k, v] of Object.entries(data)) {
      this.scrollbacks.set(k, v)
    }
  }

  clearScrollbacks(): void {
    this.scrollbacks.clear()
  }

  clearScrollbacksForThread(threadId: string): void {
    for (const [ptyId, session] of this.sessions) {
      if (session.threadId === threadId) {
        this.scrollbacks.delete(ptyId)
      }
    }
  }
}

function isRecordablePid(pid: number | undefined): pid is number {
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid !== process.pid
}
