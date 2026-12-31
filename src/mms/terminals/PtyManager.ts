import { EventEmitter } from 'events'
import { v4 as uuidv4 } from 'uuid'
import { userInfo } from 'os'
import { resolve } from 'path'
import * as pty from 'node-pty'
import { mousseVersion } from '../appVersion'
import { findOnPath } from '../harness/env'
import { programEnvironment } from './programEnvironment'
import { WorkerHandle } from './WorkerHandle'
import { countLineBreaks } from './terminalText'
import { terminalOwnerBot } from '../../shared/bots/personal/terminal'
import type { PtyOutput } from '../../shared/types'
import { threadGitEnv } from '../git/threadPushes'
import { readProcessTable } from '../running/snapshot'
import {
  ProcessLifecycleController,
  createDefaultProcessTreeSignaler,
  isOwnedPidAlive,
  runsPrograms,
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
  /** How many characters its kept chunks hold. */
  ringChars: number
  /** The terminal modes (alternate screen, bracketed paste, mouse) set in output that is no longer kept: `h` on, `l` off. */
  modes: Map<string, string>
  /** The title its programs gave it, empty with none. */
  title: string
  /** The end of its output, for a title that came in two pieces. */
  recent: string
  handle: WorkerHandle
  /** The quick action that opened it (`PtyCreateOptions.label`); agents see it as the terminal's title. */
  label?: string
  /** The shell program. */
  shell: string
  /** The folder it started in. */
  cwd: string
  startedAt: number
  lastOutputAt?: number
  /** Its width now, where long lines wrap. */
  columns: number
  rows: number
  /** The size each screen that shows it has for it, by device (`HERE`: this computer's windows), the one in use at the end. */
  sizes: Map<string, { cols: number; rows: number }>
  /** The screen in use: the last of `sizes`. */
  used?: string
}

/** This computer's windows, as a screen of a terminal; any other screen is a device's id. */
const HERE = ''

/** Another screen of a terminal is in use from now on, or none (`used` absent), or the terminal has another size. */
export interface PtyUse {
  ptyId: string
  agentId: string
  threadId: string
  used?: string
  size: { cols: number; rows: number }
  /** Another screen is in use than before; else only the size changed. */
  moved: boolean
}

/** Whether `screen` is the one in use; nothing when none is. */
export const isUsed = (used: string | undefined, screen = HERE): boolean | undefined => used === undefined ? undefined : used === screen

export interface PtyCreateOptions {
  threadId?: string
  /** The size of the view that shows it; a program draws its first screen for this size. */
  cols?: number
  rows?: number
  /** The device that view is on; this computer's windows when absent. */
  screen?: string
  /** The quick action that opened the terminal, told to agents with what runs in it (`RunningRegistry`). */
  label?: string
}

/** One of a thread's terminals as an agent sees it (`terminal_read`). Never anything that writes to it. */
export interface TerminalInfo {
  ptyId: string
  threadId: string
  title?: string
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

/** What a list of terminals says of one. */
export interface TerminalShown {
  program: string
  /** It runs more than its shell, where the platform says. */
  busy?: boolean
  /** The quick action that opened it. */
  label?: string
  /** The title its programs gave it. */
  title?: string
  /** The folder it started in. */
  cwd: string
}

interface ExitedTerminal {
  info: TerminalInfo
  scrollback: string
  droppedLines: number
  columns: number
  /** The number of its last piece of output. */
  sequence: number
}

export type PtyLookupResult =
  | { alive: true; ptyId: string; agentId: string; threadId: string; sequence: number }
  | { alive: false; ptyId: string }

export interface PtyOutputChunk {
  sequence: number
  data: string
}

export interface InjectedPtyTransport {
  handle: WorkerHandle
  pid?: number
  signal?: (force: boolean) => void
}

/** A program turning terminal modes on or off (`CSI ? 1049 h`), or resetting the terminal (`ESC c`). */
const MODE_CHANGE = /\u001bc|(?:\u001b\[|\u009b)\?([\d;]+)([hl])/gu
/** The start of an escape sequence (a string such as a title or a link included) at the end of a text. */
const CUT_SEQUENCE = /(?:\u001b[ -/]*|(?:\u001b\[|\u009b)[ -?]*|(?:\u001b[\]PX^_]|[\u0090\u0098\u009d-\u009f])[^\u0007\u001b\u009c]*\u001b?)$/u
/** The first half of a character at the end of a text. */
const CUT_CHARACTER = /[\ud800-\udbff]$/u
/** The longest sequence kept whole; an endless one is cut. */
const MAX_WHOLE_SEQUENCE = 64_000

/** The longest title of a terminal passed on. */
const MAX_TITLE = 200

/** A program's name from its path or its own title: `/usr/bin/vim`, `-zsh` (a login shell) or `C:\\...\\pwsh.exe`. */
const programName = (program: string): string =>
  (/^(\/|[A-Za-z]:\\)/.test(program) ? program.split(/[\\/]/).pop()! : program).replace(/^-|\.exe$/gi, '') || program

/** A title a program gave the terminal: `ESC ] 0 ; title BEL`. */
const TITLE = /\u001b\][02];([^\u0007\u001b\u009c]*)[\u0007\u001b\u009c]/g
/** The end of the output kept to read a title that came in two pieces. */
const TITLE_PIECE = 4 * MAX_TITLE

/**
 * A shell still open this long after it was hung up, and running nothing, is hung up once more: Bash can miss a hangup
 * that arrives while it draws its prompt, and then waits for a key. A second one would cut short a shell that is still
 * doing what it was told to do on exit.
 */
const SECOND_HANGUP_MS = 500

export class PtyManager extends EventEmitter {
  private sessions = new Map<string, PtySession>()
  /** Threads a terminal is being opened for, before it has a shell ({@link opening}). */
  private openingFor = new Map<string, number>()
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

  beginShutdown(): void {
    this.lifecycle.beginShutdown()
  }

  getActiveCount(): number {
    return this.lifecycle.getActiveCount()
  }

  async shutdown(options?: ProcessShutdownOptions): Promise<void> {
    await this.lifecycle.shutdown(options)
  }

  /** Opens the person's own shell in `cwd`, as the system's own terminal would. */
  create(agentId: string, cwd: string, options: PtyCreateOptions = {}): string {
    this.lifecycle.assertAdmits('create')
    const ptyId = uuidv4()
    const threadId = options.threadId ?? '__unbound__'
    const resolvedCwd = resolve(cwd || process.env.HOME || process.cwd())
    const env = { ...terminalEnvironment(), ...(options.threadId ? threadGitEnv(options.threadId) : {}) }
    const { shell, args } = personShell(env)
    const { cols = 120, rows = 30, screen = HERE } = options
    const instance = this.spawnPty(shell, args, { name: 'xterm-256color', cols, rows, cwd: resolvedCwd, env })

    const handle = new WorkerHandle(ptyId, agentId, 'pty')
    const session: PtySession = {
      id: ptyId,
      agentId,
      threadId,
      pty: instance,
      sequence: 0,
      ringChars: 0,
      modes: new Map(),
      title: '',
      recent: '',
      handle,
      ...(options.label ? { label: options.label } : {}),
      shell,
      cwd: resolvedCwd,
      startedAt: Date.now(),
      columns: cols,
      rows,
      ...(options.cols === undefined ? { sizes: new Map() } : { sizes: new Map([[screen, { cols, rows }]]), used: screen })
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
        const send = (signal?: string): void => {
          if (isRecordablePid(instance.pid) && !isOwnedPidAlive(instance.pid)) return
          try {
            instance.kill(signal)
          } catch {
            /* already exited */
          }
        }
        if (process.platform === 'win32') return send()
        // A terminal that closes hangs up its shell, which passes that on to what it runs.
        send(force ? 'SIGKILL' : 'SIGHUP')
        if (force) return
        setTimeout(() => {
          if (this.sessions.get(ptyId) === session && !runsPrograms(instance.pid)) send('SIGHUP')
        }, SECOND_HANGUP_MS).unref()
      }
    })

    instance.onData((data) => {
      let output = (this.scrollbacks.get(ptyId) ?? '') + data
      if (output.length > MAX_PTY_SCROLLBACK_CHARS) {
        // A character or an escape sequence is dropped whole or not at all: half of one would show as text.
        const dropped = output.slice(0, output.length - MAX_PTY_SCROLLBACK_CHARS)
          .replace(CUT_SEQUENCE, (start) => start.length > MAX_WHOLE_SEQUENCE ? start : '').replace(CUT_CHARACTER, '')
        output = output.slice(dropped.length)
        this.droppedLines.set(ptyId, (this.droppedLines.get(ptyId) ?? 0) + countLineBreaks(dropped))
        for (const [, numbers, state] of dropped.matchAll(MODE_CHANGE)) {
          if (numbers) for (const mode of numbers.split(';')) session.modes.set(mode, state)
          else session.modes.clear()
        }
      }
      this.scrollbacks.set(ptyId, output)
      session.lastOutputAt = Date.now()
      const recent = session.recent + data
      for (const [, title] of recent.matchAll(TITLE)) session.title = title.trim().slice(0, MAX_TITLE)
      session.recent = recent.slice(-TITLE_PIECE)
      session.sequence += 1
      const chunk: PtyOutputChunk = { sequence: session.sequence, data }
      const ring = this.outputRings.get(ptyId) ?? []
      ring.push(chunk)
      session.ringChars += data.length
      while (ring.length > MAX_PTY_OUTPUT_RING || (ring.length > 1 && session.ringChars > MAX_PTY_SCROLLBACK_CHARS)) session.ringChars -= ring.shift()!.data.length
      this.outputRings.set(ptyId, ring)
      this.emit('data', { ptyId, data, sequence: session.sequence, threadId, agentId })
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
    })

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
    this.lifecycle.assertAdmits('write')
    const session = this.sessions.get(ptyId)
    session?.pty.write(data)
  }

  isAlive(ptyId: string): boolean {
    return this.sessions.has(ptyId)
  }

  /**
   * Says a terminal of the thread is being opened, until the returned function is called. Taken before the thread's folder
   * is looked at, so whatever would remove that folder sees it ({@link usedBy}) or has already said it is removing it.
   */
  opening(threadId: string): () => void {
    this.openingFor.set(threadId, (this.openingFor.get(threadId) ?? 0) + 1)
    return () => {
      const left = (this.openingFor.get(threadId) ?? 1) - 1
      if (left) this.openingFor.set(threadId, left)
      else this.openingFor.delete(threadId)
    }
  }

  /** Whether the thread has a terminal open, or one being opened. */
  usedBy(threadId: string): boolean {
    return this.openingFor.has(threadId) || [...this.sessions.values()].some((session) => session.threadId === threadId)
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

  /**
   * `screen` shows the terminal at this size. The shell has the size of the screen in use: this one from now on when a
   * person uses it there (`use`), or when no other is in use. A size alone never takes the shell from another screen.
   */
  resize(ptyId: string, cols: number, rows: number, screen = HERE, use = false): void {
    this.lifecycle.assertAdmits('resize')
    const session = this.sessions.get(ptyId)
    if (!session) return
    if (use) session.sizes.delete(screen)
    if (use || session.sizes.has(screen)) session.sizes.set(screen, { cols, rows })
    else session.sizes = new Map([[screen, { cols, rows }], ...session.sizes])
    this.followLast(session)
  }

  /** `screen` no longer shows the terminal: the shell gets back the size of the one used before it. */
  left(ptyId: string, screen: string): void {
    const session = this.sessions.get(ptyId)
    if (!session?.sizes.delete(screen)) return
    try { this.followLast(session) } catch { /* the shell is ending */ }
  }

  /** Whether `screen` is the one in use (nothing when none is known to be), and the size the terminal has. */
  usedOn(ptyId: string, screen = HERE): Pick<PtyOutput, 'here' | 'size'> {
    const session = this.sessions.get(ptyId)
    return session ? { here: isUsed(session.used, screen), size: { cols: session.columns, rows: session.rows } } : {}
  }

  private followLast(session: PtySession): void {
    const [used, size = { cols: session.columns, rows: session.rows }] = [...session.sizes].at(-1) ?? []
    const moved = used !== session.used
    if (size.cols !== session.columns || size.rows !== session.rows) {
      session.pty.resize(size.cols, size.rows)
      session.columns = size.cols
      session.rows = size.rows
    } else if (!moved) return
    session.used = used
    this.emit('used', { ptyId: session.id, agentId: session.agentId, threadId: session.threadId, used, size, moved } satisfies PtyUse)
  }

  kill(ptyId: string): void {
    if (this.stopping.has(ptyId)) return
    const stopped = this.lifecycle.stopWorker(ptyId)
    this.stopping.set(ptyId, stopped)
    void stopped.then(() => {
      this.stopping.delete(ptyId)
      this.scrollbacks.delete(ptyId)
      this.outputRings.delete(ptyId)
    }, (error) => {
      // The terminal is kept as it is: a later stop request can retry; do not manufacture an exit observation.
      this.stopping.delete(ptyId)
      this.emit('termination-error', { ptyId, error: String(error) })
    })
  }

  async killAndWait(ptyId: string): Promise<void> {
    this.kill(ptyId)
    await this.stopping.get(ptyId)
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
      columns: session.columns,
      sequence: session.sequence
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

  /** The name of the program in the terminal's foreground; undefined on Windows, where node-pty only knows the terminal's type. */
  private foregroundOf(session: PtySession): string | undefined {
    if (process.platform === 'win32') return undefined
    try {
      const name = session.pty.process
      return typeof name === 'string' ? name.trim().slice(0, 200) || undefined : undefined
    } catch {
      return undefined
    }
  }

  private describe(session: PtySession): TerminalInfo {
    const foreground = this.foregroundOf(session)
    return {
      ptyId: session.id,
      threadId: session.threadId,
      ...(session.label ? { title: session.label } : {}),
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
  terminalOutput(ptyId: string): Omit<ExitedTerminal, 'info'> | undefined {
    const session = this.sessions.get(ptyId)
    if (session)
      return {
        scrollback: this.scrollbacks.get(ptyId) ?? '',
        droppedLines: this.droppedLines.get(ptyId) ?? 0,
        columns: session.columns,
        sequence: session.sequence
      }
    return this.exited.find((entry) => entry.info.ptyId === ptyId)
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

  /** What tells terminals from each other in a list (a thread's, or all), by terminal. */
  async shownIn(threadId?: string): Promise<Map<string, TerminalShown>> {
    const sessions = [...this.sessions.values()].filter((session) => !threadId || session.threadId === threadId)
    const told = process.platform !== 'win32'
    const processes = (told && sessions.length && (await readProcessTable())) || []
    return new Map(sessions.map((session) => {
      const shell = programName(session.shell)
      const foreground = programName(this.foregroundOf(session) ?? shell)
      // By that name alone, a shell in the shell and `cat log | less` once `cat` is done look like the shell.
      const { pid } = session.pty
      const group = processes.find((row) => row.pid === pid)?.tpgid
      const job = group === pid ? undefined : processes.find((row) => row.pgid === group)
      return [session.id, {
        program: foreground === shell && job ? programName(job.command.split(' ')[0]!) : foreground,
        ...(told ? { busy: foreground !== shell || job !== undefined } : {}),
        ...(session.label ? { label: session.label } : {}),
        ...(session.title ? { title: session.title } : {}),
        cwd: session.cwd
      }]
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

  /** The kept output, with the modes set before it: a full-screen program stays one when its view is made again. */
  getScrollback(ptyId: string): string {
    const modes = [...(this.sessions.get(ptyId)?.modes ?? [])].map(([mode, state]) => `\u001b[?${mode}${state}`)
    return modes.join('') + (this.scrollbacks.get(ptyId) ?? '')
  }

  /** The length of each of the newest chunks, oldest first, that the kept output ends with. */
  keptChunkLengths(ptyId: string): number[] {
    return (this.outputRings.get(ptyId) ?? []).map((chunk) => chunk.data.length)
  }

  /**
   * What the terminal printed after chunk `afterSequence` (0: all of it), for a view that shows it again. `gap` says some
   * of that is no longer held: `scrollback` is then the most recent output, to show instead of the chunks.
   */
  getOutputSince(ptyId: string, afterSequence: number): {
    sequence: number
    gap: boolean
    chunks: PtyOutputChunk[]
    scrollback?: string
  } {
    this.lifecycle.assertAdmits('getOutputSince')
    const ring = this.outputRings.get(ptyId) ?? []
    const sequence = this.sessions.get(ptyId)?.sequence ?? 0
    if (ring.length > 0 && afterSequence < ring[0].sequence - 1) return { sequence, gap: true, chunks: [], scrollback: this.getScrollback(ptyId) }
    return { sequence, gap: false, chunks: ring.filter((chunk) => chunk.sequence > afterSequence) }
  }
}

/** The person's own shell, started as this system's own terminals start it. */
function personShell(env: NodeJS.ProcessEnv): { shell: string; args: string[] } {
  if (process.platform === 'win32') return { shell: findOnPath(['pwsh.exe'], { env, searchPath: [] }) ?? 'powershell.exe', args: ['-NoLogo'] }
  // A Mac terminal starts a login shell, which is where the person's PATH is set up there; a Linux one does not.
  return { shell: env.SHELL || userInfo().shell || '/bin/sh', args: process.platform === 'darwin' ? ['-l'] : [] }
}

/** The person's environment, with what a terminal tells programs about itself. */
function terminalEnvironment(): Record<string, string> {
  const env: Record<string, string> = { ...programEnvironment(), COLORTERM: 'truecolor', TERM_PROGRAM: 'Mousse', TERM_PROGRAM_VERSION: mousseVersion() }
  // A Mac app started from the Dock or at login has no locale, and without one a shell cannot show or type é or 漢.
  if (process.platform === 'darwin' && !env.LC_ALL && !env.LC_CTYPE && !env.LANG) env.LANG = 'en_US.UTF-8'
  return env
}

function isRecordablePid(pid: number | undefined): pid is number {
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid !== process.pid
}
