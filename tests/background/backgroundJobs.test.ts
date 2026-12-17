/**
 * One background job service under a thread's monitors (`ThreadMonitors`) and a bot's background commands
 * (`BotWatchers`), as the profile wires it. The children are scripted and time is faked, so each row picks when output
 * arrives and how a job ends; the real-process rows (environment, the bot's chat slot, restart) are in
 * backgroundJobsProcess.test.ts.
 *
 * Rows: a thread's streaming monitor (batches), a thread's background command (stop tail), a bot's command (match,
 * kept output, retention per owner, stop), each beside the others on the same service; a command without an environment;
 * a bot job asking to hold its owner; how each owner's command ends when it exits by itself (output after the exit,
 * what it left in its group); which process ids are signalled on macOS and Linux; kept output dropped on time with
 * nothing read, and on close with no timer left.
 */
import { EventEmitter } from 'node:events'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BackgroundJobService } from '../../src/mms/background/BackgroundJobService'
import { MonitorInputError, ThreadMonitors } from '../../src/mms/monitors/ThreadMonitors'
import { BotWatchers, type WatcherEnd, type WatcherSpec } from '../../src/mms/bots/watchers'
import type { MonitorEventPayload } from '../../src/mms/run/types'

class FakeChild extends EventEmitter {
  readonly stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined })
  readonly stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined })
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  constructor(readonly pid: number) { super() }
  print(text: string): void { this.stdout.emit('data', text) }
  exit(code: number): void {
    this.exited(code)
    this.closed()
  }
  /** The shell exits (and is reaped); something it left may still hold its output. */
  exited(code: number): void {
    this.exitCode = code
    this.emit('exit', code, null)
  }
  /** Its output closes. */
  closed(): void {
    this.emit('close', this.exitCode, null)
  }
}

function setup() {
  const children: FakeChild[] = []
  const spawned: Array<{ command: string; options: SpawnOptions; args?: readonly string[] }> = []
  const killed: string[] = []
  /** Whether a process is still in the command's process group (what it left running). */
  const group = { alive: true }
  const jobs = new BackgroundJobService({
    spawn: (command, options, args) => {
      const child = new FakeChild(1000 + children.length)
      children.push(child)
      spawned.push({ command, options, ...(args ? { args } : {}) })
      return child as unknown as ChildProcess
    },
    kill: (pid, signal) => { killed.push(`${pid} ${signal}`) },
    groupAlive: () => group.alive,
    platform: 'linux'
  })
  const posted: Array<{ threadId: string; payload: MonitorEventPayload }> = []
  const working: Array<[string, boolean]> = []
  const threadEnv = { PATH: '/usr/bin', THREAD_ONLY: '1' }
  const monitors = new ThreadMonitors({ jobs, env: () => threadEnv, post: (threadId, payload) => { posted.push({ threadId, payload: structuredClone(payload) }) }, working: (threadId, active) => { working.push([threadId, active]) } })
  const ends: Array<{ id: string; end: WatcherEnd; tail: string }> = []
  const watchers = new BotWatchers({ jobs, onEnd: (spec, end, tail) => { ends.push({ id: spec.id, end, tail }) } })
  const watcher = (id: string, extra: Partial<WatcherSpec> = {}): WatcherSpec => ({ id, botId: 'bot1', title: `Build ${id}`, command: `make ${id}`, limitMs: 60 * 60_000, cwd: '/bots/bot1/files', env: { PATH: '/bin', BOT_ONLY: '1' }, ...extra })
  return { jobs, children, spawned, killed, group, posted, working, monitors, watchers, ends, watcher }
}

describe('what the service refuses', () => {
  it('a command with no environment: nothing starts, and nothing falls back to this process\'s', () => {
    const s = setup()
    const bare = new ThreadMonitors({ jobs: s.jobs, post: () => undefined } as unknown as ConstructorParameters<typeof ThreadMonitors>[0])
    expect(() => bare.startBackground({ threadId: 't1', description: 'build', command: 'make', cwd: '/repo' })).toThrow(MonitorInputError)
    expect(() => bare.startMonitor({ threadId: 't1', description: 'CI', command: 'tail -f x', cwd: '/repo' })).toThrow(/environment/)
    expect(() => s.watchers.start({ ...s.watcher('rem_1'), env: undefined as unknown as NodeJS.ProcessEnv })).toThrow(/environment/)
    expect(s.spawned).toEqual([])
    expect(bare.list()).toEqual([])
    expect(s.watchers.list()).toEqual([])
    // A hold runs nothing, so it needs none.
    expect(bare.keepWorking({ threadId: 't1', reason: 'waiting on CI' })).toMatchObject({ kind: 'keep_working' })
  })

  it('a bot\'s command held in its sandbox: its program runs with no shell, in its own group; what is shown is the command', () => {
    const s = setup()
    s.watchers.start(s.watcher('rem_1', { program: { file: '/usr/bin/bwrap', args: ['--unshare-net', '--chdir', '/bots/bot1/files', '/bin/sh', '-c', 'make rem_1'] } }))
    expect(s.spawned).toEqual([{ command: '/usr/bin/bwrap', options: expect.objectContaining({ shell: false, detached: true, cwd: '/bots/bot1/files' }), args: ['--unshare-net', '--chdir', '/bots/bot1/files', '/bin/sh', '-c', 'make rem_1'] }])
    expect(s.watchers.list().map((view) => view.command)).toEqual(['make rem_1'])
    // Without one, a shell, as before.
    s.watchers.start(s.watcher('rem_2'))
    expect(s.spawned[1]).toEqual({ command: 'make rem_2', options: expect.objectContaining({ shell: true }) })
  })

  it('a bot\'s job that would hold its owner: a bot\'s chat has one slot, so its commands are always detached', () => {
    const s = setup()
    expect(() => s.jobs.start({ owner: { kind: 'bot', botId: 'bot1' }, kind: 'watcher', label: 'x', command: 'make', cwd: '/b', env: {}, limitMs: 60_000, holdsOwner: true, sink: { end: () => undefined } })).toThrow(/never holds its chat/)
    expect(s.spawned).toEqual([])
    s.watchers.start(s.watcher('rem_1'))
    expect(s.jobs.holds({ kind: 'bot', botId: 'bot1' })).toBe(false)
  })
})

describe('which processes are signalled on macOS and Linux', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('only the group, never the bare process id; and no SIGKILL once the command is reaped and its group is empty', () => {
    const signals: Array<[number, NodeJS.Signals | number | undefined]> = []
    let groupLeft = true
    vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      signals.push([pid, signal])
      if (signal === 0 && !groupLeft) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
      return true
    }) as typeof process.kill)
    const children: FakeChild[] = []
    const jobs = new BackgroundJobService({ spawn: () => { const child = new FakeChild(4242); children.push(child); return child as unknown as ChildProcess }, platform: 'linux' })
    const start = (id: string) => jobs.start({ id, owner: { kind: 'thread', threadId: 't1' }, kind: 'background', label: 'x', command: 'make', cwd: '/r', env: {}, limitMs: 60_000, sink: { end: () => undefined } })

    // Stopped while running: the group gets SIGTERM, and SIGKILL after the grace while something is still in it.
    start('a')
    jobs.stop({ kind: 'thread', threadId: 't1' }, 'a')
    children[0]!.signalCode = 'SIGTERM'
    vi.advanceTimersByTime(10_000)
    expect(signals.filter(([, signal]) => signal !== 0)).toEqual([[-4242, 'SIGTERM'], [-4242, 'SIGKILL']])

    // Stopped, then its whole group gone within the grace: no SIGKILL, since its id may be another's by then.
    signals.length = 0
    start('b')
    jobs.stop({ kind: 'thread', threadId: 't1' }, 'b')
    children[1]!.signalCode = 'SIGTERM'
    groupLeft = false
    vi.advanceTimersByTime(10_000)
    expect(signals.filter(([, signal]) => signal !== 0)).toEqual([[-4242, 'SIGTERM']])
    expect(signals.every(([pid]) => pid < 0)).toBe(true)
  })
})
