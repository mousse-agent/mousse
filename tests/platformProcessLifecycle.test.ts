import { once } from 'node:events'
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'
import * as nodePty from 'node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PtyManager } from '../src/mms/terminals/PtyManager'
import { WorkerHandle } from '../src/mms/terminals/WorkerHandle'
import {
  ProcessLifecycleController,
  ProcessAdmissionError,
  ProcessShutdownError,
  createDefaultProcessTreeSignaler,
  windowsTaskkillArgs,
  type OwnedTreeSignal
} from '../src/mms/terminals/processLifecycle'
import {
  heartbeatCommand,
  heartbeatLineCount,
  heartbeatPath,
  makeLifecycleTempRoot,
  pidPath,
  readOwnedPidFile,
  removeOwnedTempRoot,
  waitForHeartbeat,
  waitUntilPidGone
} from './fixtures/agent-platform/process-lifecycle/ownedTemp'
import { spawnOwnedShell } from './fixtures/agent-platform/process-lifecycle/ownedShell'
import { OwnedProcessUnavailableError } from '../src/mms/terminals/darwinProcess'

const originalMousseHome = process.env.MOUSSE_HOME
const tempRoots: string[] = []

interface LifecycleRunner {
  beginShutdown(): void
  getActiveCount(): number
  shutdown(options?: { timeoutMs?: number }): Promise<void>
}

const runners: LifecycleRunner[] = []

function trackRoot(root: string): string {
  tempRoots.push(root)
  return root
}

function trackRunner<T extends LifecycleRunner>(
  runner: T
): T {
  runners.push(runner)
  return runner
}

async function waitMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

function heartbeatEnv(dir: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    LIFECYCLE_HEARTBEAT_DIR: dir,
    LIFECYCLE_ROLE: 'child',
    LIFECYCLE_HEARTBEAT_MS: '80',
    ...extra
  }
}

/** A terminal manager whose shell runs `command` and ends with it, with `env()` added when each one starts. */
function terminalsRunning(command: string, env: () => Record<string, string> = () => ({})): PtyManager {
  return trackRunner(new PtyManager({
    spawnPty: (shell, _args, options) => nodePty.spawn(
      shell,
      process.platform === 'win32' ? ['-NoLogo', '-NoProfile', '-Command', command] : ['-c', command],
      { ...options, env: { ...options.env, ...env() } } as nodePty.IPtyForkOptions
    )
  }))
}

beforeEach(() => {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), 'mousse-process-lifecycle-home-'))
  trackRoot(home)
  process.env.MOUSSE_HOME = home
})

afterEach(async () => {
  for (const runner of runners.splice(0)) {
    try {
      runner.beginShutdown()
    } catch {
      /* already stopped */
    }
    try {
      await runner.shutdown({ timeoutMs: 8_000 })
    } catch {
      /* timeout: remaining ownership is diagnosed by the test */
    }
  }
  for (const root of tempRoots.splice(0)) {
    try {
      removeOwnedTempRoot(root)
    } catch {
      /* best-effort after containment check inside the helper */
    }
  }
  if (originalMousseHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = originalMousseHome
})

describe('WorkerHandle exit/close publication', () => {
  it('publishes exit and close exactly once and never synthesizes them from a kill call', async () => {
    const handle = new WorkerHandle('h1', 'agent-a', 'pty')
    expect(handle.alive).toBe(true)
    expect(handle.closed).toBe(false)
    const first = handle.recordExit(1, 'SIGTERM')
    const second = handle.recordExit(0, null)
    expect(second).toBe(first)
    expect(first.code).toBe(1)
    expect(first.signal).toBe('SIGTERM')
    expect(handle.alive).toBe(false)
    handle.recordClose()
    handle.recordClose()
    expect(handle.closed).toBe(true)
    await expect(handle.waitForExit()).resolves.toBe(first)
    await expect(handle.waitForClose()).resolves.toBeUndefined()
  })
})

describe.runIf(process.platform !== 'win32')('what a terminal runs besides its shell', () => {
  it.each([
    ['a pipeline whose first program is done', 'true | sleep 20', 'sleep'],
    ['a shell in the shell', 'sh -c "sleep 20; true"', 'sh']
  ])('is told right for %s', async (_name, command, program) => {
    vi.stubEnv('SHELL', '/bin/sh')
    try {
      const manager = trackRunner(new PtyManager({ spawnPty: (shell, _args, options) => nodePty.spawn(shell, ['-i'], options as nodePty.IPtyForkOptions) }))
      const id = manager.create('shell', tempRoots[0]!)
      await vi.waitFor(() => expect(manager.getScrollback(id)).not.toBe(''), { timeout: 5_000 })
      const shown = async () => (await manager.shownIn()).get(id)
      await vi.waitFor(async () => expect(await shown()).toMatchObject({ program: 'sh', busy: false }), { timeout: 5_000 })
      manager.write(id, `${command}\r`)
      await vi.waitFor(async () => expect(await shown()).toMatchObject({ program, busy: true }), { timeout: 5_000 })
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('owned tree signaling', () => {
  it('builds taskkill arguments from the exact recorded pid and never from a process name', () => {
    const term = windowsTaskkillArgs(77, 'term')
    const force = windowsTaskkillArgs(77, 'kill')
    expect(term).toEqual(['/PID', '77', '/T'])
    expect(force).toEqual(['/PID', '77', '/T', '/F'])
    expect(term.join(' ')).not.toMatch(/\/IM/i)
    expect(force.join(' ')).not.toMatch(/\/IM/i)
    expect(term.some((part) => part.includes(' '))).toBe(false)
  })
})

describe('ProcessLifecycleController real process lifecycle', () => {
  it('shutdown waits for an owned shell/node tree and stops heartbeats', async () => {
    const root = trackRoot(makeLifecycleTempRoot())
    const beats = join(root, 'beats')
    const controller = trackRunner(new ProcessLifecycleController('pty', createDefaultProcessTreeSignaler()))
    spawnOwnedShell(controller, 'agent-tree', root, heartbeatCommand(), heartbeatEnv(beats, { LIFECYCLE_SPAWN_GRANDCHILD: '1' }))
    await waitForHeartbeat(heartbeatPath(beats, 'child'))
    await waitForHeartbeat(heartbeatPath(beats, 'grandchild'))
    const childPid = readOwnedPidFile(pidPath(beats, 'child'))
    const grandchildPid = readOwnedPidFile(pidPath(beats, 'grandchild'))
    expect(childPid).not.toBe(process.pid)
    expect(grandchildPid).not.toBe(process.pid)
    expect(controller.getActiveCount()).toBe(1)

    controller.beginShutdown()
    expect(() => spawnOwnedShell(controller, 'agent-late', root, heartbeatCommand(), heartbeatEnv(beats))).toThrow(ProcessAdmissionError)
    const first = controller.shutdown({ timeoutMs: 20_000 })
    const second = controller.shutdown({ timeoutMs: 20_000 })
    expect(second).toBe(first)
    await first
    await controller.shutdown({ timeoutMs: 1_000 })

    expect(controller.getActiveCount()).toBe(0)
    await waitUntilPidGone(childPid, 'owned child')
    await waitUntilPidGone(grandchildPid, 'owned grandchild')
    const childLines = heartbeatLineCount(heartbeatPath(beats, 'child'))
    const grandLines = heartbeatLineCount(heartbeatPath(beats, 'grandchild'))
    await waitMs(350)
    expect(heartbeatLineCount(heartbeatPath(beats, 'child'))).toBe(childLines)
    expect(heartbeatLineCount(heartbeatPath(beats, 'grandchild'))).toBe(grandLines)
  }, 40_000)
})

describe('injected transport edges', () => {
  it('does not capture or signal a reusable parent PID after exit while its pipes remain open', async () => {
    const handle = new WorkerHandle('exited-open-pipes', 'agent-tree', 'pty')
    const runner = trackRunner(new PtyManager({ treeSignaler: {
      capture() { throw new Error('Cannot capture an exited parent') },
      signal() { throw new Error('Cannot signal an exited parent') }
    } }))
    runner.adoptTransportForTests({ handle, pid: 88_888, signal: () => { throw new Error('Cannot kill an exited handle') } })
    handle.recordExit(0, null)
    const draining = runner.shutdown({ timeoutMs: 500 })
    expect(runner.getActiveCount()).toBe(1)
    handle.recordClose()
    await draining
    expect(runner.getActiveCount()).toBe(0)
  })

  it('retains captured descendants through timeout and retries without recapturing a dead parent PID', async () => {
    const handle = new WorkerHandle('captured-timeout', 'agent-tree', 'pty')
    let alive = true
    let allowExit = false
    let captures = 0
    const runner = trackRunner(new PtyManager({ treeSignaler: {
      capture() {
        captures += 1
        return { isAlive: () => alive, signal: () => { if (allowExit) alive = false } }
      },
      signal() { throw new Error('A captured tree must not be rediscovered by numeric PID') }
    } }))
    runner.adoptTransportForTests({ handle, pid: 88_888, signal: () => {
      handle.recordExit(null, 'SIGTERM')
      handle.recordClose()
    } })
    await expect(runner.shutdown({ timeoutMs: 150 })).rejects.toMatchObject({
      code: 'shutdown_timeout',
      remaining: [expect.objectContaining({ alive: false, closed: true, capturedTreeAlive: true })]
    })
    expect(runner.getActiveCount()).toBe(1)
    allowExit = true
    await runner.shutdown({ timeoutMs: 500 })
    expect(captures).toBe(1)
    expect(runner.getActiveCount()).toBe(0)
  })

  it('captures the descendant tree before local termination can reparent it', async () => {
    const events: string[] = []
    const handle = new WorkerHandle('capture-first', 'agent-tree', 'pty')
    let descendantsAttached = true
    const runner = trackRunner(new PtyManager({
      treeSignaler: {
        signal() {
          events.push(descendantsAttached ? 'captured-descendants' : 'lost-descendants')
        }
      }
    }))
    runner.adoptTransportForTests({
      handle, pid: 88_888,
      signal: () => {
        descendantsAttached = false
        events.push('local-kill')
        queueMicrotask(() => { handle.recordExit(null, 'SIGTERM'); handle.recordClose() })
      }
    })
    await runner.shutdown({ timeoutMs: 1_000 })
    expect(events).toEqual(['captured-descendants', 'local-kill'])
    expect(runner.getActiveCount()).toBe(0)
  })

  it('awaits tree termination after parent close and never re-targets the reusable pid', async () => {
    let finishTreeSignal!: () => void
    const treeSignal = new Promise<void>((resolve) => { finishTreeSignal = resolve })
    const signals: OwnedTreeSignal[] = []
    const handle = new WorkerHandle('parent-exits-first', 'agent-tree', 'pty')
    const runner = trackRunner(new PtyManager({
      treeSignaler: {
        signal(_pid, mode) {
          signals.push(mode)
          return treeSignal
        }
      }
    }))
    runner.adoptTransportForTests({ handle, pid: 88_888 })

    runner.beginShutdown()
    runner.beginShutdown()
    const draining = runner.shutdown({ timeoutMs: 10_000 })
    handle.recordExit(0, null)
    handle.recordClose()
    await Promise.resolve()

    expect(runner.getActiveCount()).toBe(1)
    expect(signals).toEqual(['term'])

    finishTreeSignal()
    await draining
    await runner.shutdown({ timeoutMs: 100 })
    expect(runner.getActiveCount()).toBe(0)
    expect(signals).toEqual(['term'])
  })

  it('retains a failed tree signal for diagnosis and safely retries while the handle is alive', async () => {
    const handle = new WorkerHandle('retry-tree', 'agent-retry', 'pty')
    let allowSignal = false
    const runner = trackRunner(new PtyManager({
      treeSignaler: {
        signal() {
          if (!allowSignal) return Promise.reject(new Error('tree signal unavailable'))
          queueMicrotask(() => {
            handle.recordExit(null, 'SIGTERM')
            handle.recordClose()
          })
          return Promise.resolve()
        }
      }
    }))
    runner.adoptTransportForTests({ handle, pid: 77_777 })

    const first = await runner.shutdown({ timeoutMs: 150 }).catch((error: unknown) => error)
    expect(first).toBeInstanceOf(ProcessShutdownError)
    expect((first as ProcessShutdownError).remaining).toEqual([
      expect.objectContaining({ treeSignalError: 'tree signal unavailable' })
    ])
    expect(runner.getActiveCount()).toBe(1)

    allowSignal = true
    await runner.shutdown({ timeoutMs: 1_000 })
    expect(runner.getActiveCount()).toBe(0)
  })

  it('fails closed on timeout, shares the in-flight operation, and retains ownership to retry', async () => {
    const signals: OwnedTreeSignal[] = []
    const handle = new WorkerHandle('injected-timeout', 'agent-injected', 'pty')
    // The controller itself: the in-flight drain it shares is the operation under test.
    const runner = trackRunner(
      new ProcessLifecycleController('pty', {
        signal(_pid, mode) {
          signals.push(mode)
        }
      })
    )
    const adopt = (owned: WorkerHandle, signalLocal?: (force: boolean) => void) => {
      runner.assertAdmits('create')
      runner.track({ id: owned.id, agentId: owned.agentId, kind: 'pty', pid: undefined, handle: owned, signaled: false, signalLocal })
    }
    adopt(handle, (force) => {
      signals.push(force ? 'kill' : 'term')
    })
    expect(runner.getActiveCount()).toBe(1)

    const first = runner.shutdown({ timeoutMs: 200 })
    const second = runner.shutdown({ timeoutMs: 200 })
    expect(second).toBe(first)
    const error = await first.then(
      () => {
        throw new Error('injected timeout transport must not report drained')
      },
      (reason: unknown) => reason
    )
    expect(error).toBeInstanceOf(ProcessShutdownError)
    const shutdownError = error as ProcessShutdownError
    expect(shutdownError.code).toBe('shutdown_timeout')
    expect(shutdownError.remaining).toEqual([
      expect.objectContaining({
        id: 'injected-timeout',
        alive: true,
        closed: false,
        signaled: true
      })
    ])
    expect(runner.getActiveCount()).toBe(1)
    expect(handle.alive).toBe(true)
    expect(handle.exit).toBeUndefined()
    expect(signals.length).toBeGreaterThan(0)

    const retry = runner.shutdown({ timeoutMs: 150 })
    await expect(retry).rejects.toBeInstanceOf(ProcessShutdownError)
    handle.recordExit(null, null, 'late-observed-exit')
    handle.recordClose()
    await runner.shutdown({ timeoutMs: 1_000 })
    expect(runner.getActiveCount()).toBe(0)
    expect(() => adopt(new WorkerHandle('reopen', 'agent-injected', 'pty'))).toThrow(ProcessAdmissionError)
  })
})

describe('PtyManager real process lifecycle', () => {
  it('shutdown waits for onExit of an owned PTY running a heartbeat child', async () => {
    const root = trackRoot(makeLifecycleTempRoot())
    const beats = join(root, 'beats')
    const manager = terminalsRunning(heartbeatCommand(), () => heartbeatEnv(beats, { LIFECYCLE_SPAWN_GRANDCHILD: '1' }))
    const ptyId = manager.create('agent-pty', root, { threadId: 'thread-a' })
    await waitForHeartbeat(heartbeatPath(beats, 'child'), 2, 20_000)
    await waitForHeartbeat(heartbeatPath(beats, 'grandchild'), 2, 20_000)
    const childPid = readOwnedPidFile(pidPath(beats, 'child'))
    const grandchildPid = readOwnedPidFile(pidPath(beats, 'grandchild'))
    expect(manager.isAlive(ptyId)).toBe(true)
    expect(manager.getActiveCount()).toBe(1)

    manager.beginShutdown()
    expect(() => manager.write(ptyId, 'echo still-open\r')).toThrow(ProcessAdmissionError)
    expect(() => manager.create('agent-pty', root)).toThrow(ProcessAdmissionError)
    await manager.shutdown({ timeoutMs: 25_000 })
    await manager.shutdown({ timeoutMs: 500 })

    expect(manager.getActiveCount()).toBe(0)
    expect(manager.isAlive(ptyId)).toBe(false)
    await waitUntilPidGone(childPid, 'pty child')
    await waitUntilPidGone(grandchildPid, 'pty grandchild')
    const lines = heartbeatLineCount(heartbeatPath(beats, 'child'))
    await waitMs(350)
    expect(heartbeatLineCount(heartbeatPath(beats, 'child'))).toBe(lines)
    expect(() => manager.getOutputSince(ptyId, 0)).toThrow(ProcessAdmissionError)
  }, 45_000)

  it('killByThreadId preserves the other thread session map while still tracking the killed PTY until exit', async () => {
    const root = trackRoot(makeLifecycleTempRoot())
    const beatsA = join(root, 'a')
    const beatsB = join(root, 'b')
    let beats = beatsA
    const manager = terminalsRunning(heartbeatCommand(), () => heartbeatEnv(beats))
    const ptyA = manager.create('agent-a', root, { threadId: 'thread-a' })
    beats = beatsB
    const ptyB = manager.create('agent-b', root, { threadId: 'thread-b' })
    await waitForHeartbeat(heartbeatPath(beatsA, 'child'), 2, 20_000)
    await waitForHeartbeat(heartbeatPath(beatsB, 'child'), 2, 20_000)
    manager.killByThreadId('thread-a')
    // A requested stop is not evidence that the process has exited.
    expect(manager.isAlive(ptyA)).toBe(true)
    expect(manager.isAlive(ptyB)).toBe(true)
    expect(manager.list('thread-b')).toHaveLength(1)
    expect(manager.getActiveCount()).toBe(2)
    await manager.killAndWait(ptyA)
    expect(manager.isAlive(ptyA)).toBe(false)
    expect(manager.isAlive(ptyB)).toBe(true)
    expect(manager.getActiveCount()).toBe(1)
    await waitUntilPidGone(readOwnedPidFile(pidPath(beatsA, 'child')), 'stopped thread PTY child')
    await manager.shutdown({ timeoutMs: 25_000 })
    expect(manager.getActiveCount()).toBe(0)
    expect(manager.isAlive(ptyB)).toBe(false)
  }, 45_000)
})

it.runIf(process.platform !== 'win32' && existsSync('/bin/bash'))('closes interactive Bash without forcing the shell to exit', async () => {
  const root = trackRoot(makeLifecycleTempRoot())
  const manager = trackRunner(new PtyManager())
  const prompt = once(manager, 'data')
  const exit = once(manager, 'exit')
  for (const [name, value] of Object.entries({ SHELL: '/bin/bash', HOME: root, HISTFILE: '/dev/null' })) vi.stubEnv(name, value)
  try {
    const id = manager.create('shell', root)
    await prompt
    await manager.killAndWait(id)
    expect(manager.isAlive(id)).toBe(false)
    expect(manager.getActiveCount()).toBe(0)
    expect((await exit)[0].signal).not.toBe(String(constants.signals.SIGKILL))
  } finally {
    vi.unstubAllEnvs()
  }
}, 20_000)

it.runIf(process.platform !== 'win32' && existsSync('/bin/bash'))('lets what a closed terminal runs clean up', async () => {
  const root = trackRoot(makeLifecycleTempRoot())
  const manager = terminalsRunning("trap 'read -t 0.1; echo done > cleaned; exit 0' HUP TERM; echo ready; read -r")
  const ready = once(manager, 'data')
  vi.stubEnv('SHELL', '/bin/bash')
  try {
    const id = manager.create('command', root)
    await ready
    await manager.killAndWait(id)
    expect(existsSync(join(root, 'cleaned'))).toBe(true)
  } finally {
    vi.unstubAllEnvs()
  }
}, 20_000)

it.runIf(process.platform !== 'win32' && existsSync('/bin/bash'))('asks a shell that missed the first request to close again, long before it is forced', async () => {
  const root = trackRoot(makeLifecycleTempRoot())
  const manager = terminalsRunning("trap '' TERM; trap 'if [ $asked ]; then exit 0; fi; asked=1' HUP; echo ready; while :; do read -t 0.1 -r; done")
  const ready = once(manager, 'data')
  const exit = once(manager, 'exit')
  vi.stubEnv('SHELL', '/bin/bash')
  try {
    const id = manager.create('command', root)
    await ready
    await manager.killAndWait(id)
    expect((await exit)[0].signal).not.toBe(String(constants.signals.SIGKILL))
  } finally {
    vi.unstubAllEnvs()
  }
}, 20_000)

it.runIf(process.platform !== 'win32' && existsSync('/bin/bash'))('lets a shell finish what it does on exit', async () => {
  const root = trackRoot(makeLifecycleTempRoot())
  // macOS opens a login shell, which reads the profile instead.
  for (const file of ['.bashrc', '.bash_profile']) writeFileSync(join(root, file), `trap 'sleep 1; echo done > "${root}/cleaned"' EXIT\n`)
  const manager = trackRunner(new PtyManager())
  const prompt = once(manager, 'data')
  for (const [name, value] of Object.entries({ SHELL: '/bin/bash', HOME: root, HISTFILE: '/dev/null' })) vi.stubEnv(name, value)
  try {
    const id = manager.create('shell', root)
    await prompt
    await manager.killAndWait(id)
    expect(existsSync(join(root, 'cleaned'))).toBe(true)
  } finally {
    vi.unstubAllEnvs()
  }
}, 20_000)

describe.runIf(process.platform === 'win32')('Windows terminal close', () => {
  it('closes an idle PowerShell terminal well before the forced-stop point of a 15 s stop', async () => {
    const root = trackRoot(makeLifecycleTempRoot())
    const manager = trackRunner(new PtyManager())
    const ptyId = manager.create('agent-idle', root, { threadId: 'thread-idle' })
    let output = ''
    manager.on('data', (event: { ptyId: string; data: string }) => { if (event.ptyId === ptyId) output += event.data })
    // The typed line echoes back as written; only the shell running it prints the joined word.
    manager.write(ptyId, "Write-Output ('shell-' + 'ready')\r")
    const readyBy = Date.now() + 20_000
    while (!output.includes('shell-ready')) {
      if (Date.now() > readyBy) throw new Error(`PowerShell never ran a command; output: ${output.slice(-400)}`)
      await waitMs(50)
    }

    const startedAt = Date.now()
    await manager.killAndWait(ptyId)
    const closeMs = Date.now() - startedAt

    expect(manager.isAlive(ptyId)).toBe(false)
    expect(manager.getActiveCount()).toBe(0)
    // A stop forces at half its 15 s limit; the shell must be gone well before then.
    expect(closeMs).toBeLessThan(5_000)
  }, 40_000)
})

describe('PtyManager injected timeout', () => {
  it('does not treat a kill signal as exit when the transport never closes', async () => {
    const handle = new WorkerHandle('pty-injected', 'agent-pty', 'pty')
    const manager = trackRunner(new PtyManager({ treeSignaler: { signal() {} } }))
    manager.adoptTransportForTests({ handle, signal: () => undefined })
    manager.beginShutdown()
    await expect(manager.shutdown({ timeoutMs: 180 })).rejects.toMatchObject({
      code: 'shutdown_timeout',
      remaining: [expect.objectContaining({ id: 'pty-injected', alive: true, closed: false })]
    })
    expect(handle.exit).toBeUndefined()
    expect(manager.getActiveCount()).toBe(1)
    handle.recordExit(null, 'SIGKILL')
    expect(manager.getActiveCount()).toBe(1)
    handle.recordClose()
    await manager.shutdown({ timeoutMs: 500 })
    expect(manager.getActiveCount()).toBe(0)
  })
})

describe.skipIf(process.platform === 'win32')('POSIX non-cooperative child', () => {
  it('retains a captured SIGTERM-ignoring descendant after parent exit, then escalates on retry', async () => {
    const root = trackRoot(makeLifecycleTempRoot())
    const beats = join(root, 'beats')
    const runner = trackRunner(new ProcessLifecycleController('pty', createDefaultProcessTreeSignaler()))
    spawnOwnedShell(runner, 'agent-orphan', root, heartbeatCommand(),
      heartbeatEnv(beats, { LIFECYCLE_SPAWN_GRANDCHILD: '1', LIFECYCLE_GRANDCHILD_IGNORE_STOP: '1' }))
    await waitForHeartbeat(heartbeatPath(beats, 'child'))
    await waitForHeartbeat(heartbeatPath(beats, 'grandchild'))
    const childPid = readOwnedPidFile(pidPath(beats, 'child'))
    const grandchildPid = readOwnedPidFile(pidPath(beats, 'grandchild'))
    runner.signalWorker('agent-orphan', false)
    await waitUntilPidGone(childPid, 'cooperative parent')
    await waitMs(150)
    expect(runner.getActiveCount()).toBe(1)
    const lines = heartbeatLineCount(heartbeatPath(beats, 'grandchild'))
    await waitMs(150)
    expect(heartbeatLineCount(heartbeatPath(beats, 'grandchild'))).toBeGreaterThan(lines)
    await runner.shutdown({ timeoutMs: 2_000 })
    expect(runner.getActiveCount()).toBe(0)
    await waitUntilPidGone(grandchildPid, 'captured non-cooperative grandchild')
    const stopped = heartbeatLineCount(heartbeatPath(beats, 'grandchild'))
    await waitMs(150)
    expect(heartbeatLineCount(heartbeatPath(beats, 'grandchild'))).toBe(stopped)
  }, 20_000)

  it('does not report drained while SIGTERM is ignored, then force-kills the owned pid', async () => {
    const root = trackRoot(makeLifecycleTempRoot())
    const beats = join(root, 'beats')
    const runner = trackRunner(new ProcessLifecycleController('pty', createDefaultProcessTreeSignaler()))
    spawnOwnedShell(runner, 'agent-ignore', root, heartbeatCommand(), heartbeatEnv(beats, { LIFECYCLE_IGNORE_STOP: '1' }))
    await waitForHeartbeat(heartbeatPath(beats, 'child'))
    const childPid = readOwnedPidFile(pidPath(beats, 'child'))
    await runner.shutdown({ timeoutMs: 8_000 })
    expect(runner.getActiveCount()).toBe(0)
    await waitUntilPidGone(childPid, 'posix ignore-stop child')
  }, 20_000)
})


describe('individual terminal termination', () => {
  it('escalates before exit and leaves other process admission and ownership intact', async () => {
    const controller = new ProcessLifecycleController('pty', { signal() {} })
    const stopped = new WorkerHandle('stopped', 'agent-a', 'pty')
    const other = new WorkerHandle('other', 'agent-b', 'pty')
    const signals: boolean[] = []
    controller.track({ id: 'stopped', agentId: 'agent-a', kind: 'pty', pid: undefined, handle: stopped, signaled: false,
      signalLocal(force) { signals.push(force); if (force) { stopped.recordExit(null, 'SIGKILL'); stopped.recordClose() } } })
    controller.track({ id: 'other', agentId: 'agent-b', kind: 'pty', pid: undefined, handle: other, signaled: false })
    const stopping = controller.stopWorker('stopped', { timeoutMs: 120 })
    expect(stopped.alive).toBe(true)
    expect(controller.snapshotRemaining()).toHaveLength(2)
    await stopping
    expect(signals).toEqual([false, true])
    expect(controller.snapshotRemaining()).toEqual([expect.objectContaining({ id: 'other', alive: true, signaled: false })])
    expect(() => controller.assertAdmits('create')).not.toThrow()
    other.recordExit(0, null); other.recordClose()
  })

  it('fails a terminal close at once when the process addon cannot be used, and keeps the shell owned', async () => {
    const handle = new WorkerHandle('no-addon', 'agent-a', 'pty')
    let usable = false
    const locals: boolean[] = []
    const manager = trackRunner(new PtyManager({ treeSignaler: {
      capture() {
        if (!usable) throw new OwnedProcessUnavailableError('Darwin owned-process artifact verification failed')
        return { isAlive: () => handle.alive, signal: () => { handle.recordExit(null, 'SIGTERM'); handle.recordClose() } }
      },
      signal() { throw new Error('not used: capture is available') }
    } }))
    const ptyId = manager.adoptTransportForTests({ handle, pid: 66_666, signal: (force) => { locals.push(force) } })
    const startedAt = Date.now()
    await expect(manager.killAndWait(ptyId)).rejects.toMatchObject({
      code: 'stop_unavailable', message: expect.stringContaining('artifact verification failed')
    })
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    // Nothing was signaled and the shell is still owned, so a later close can retry.
    expect(locals).toEqual([])
    expect(handle.alive).toBe(true)
    expect(manager.getActiveCount()).toBe(1)
    usable = true
    await manager.killAndWait(ptyId)
    expect(manager.getActiveCount()).toBe(0)
  })

  // A graceful signal that is delivered but ends nothing (Windows taskkill without /F on a console shell).
  it.each([
    ['closing one terminal', (c: ProcessLifecycleController) => c.stopWorker('shell', { timeoutMs: 10_000 })],
    ['shutting down', (c: ProcessLifecycleController) => c.shutdown({ timeoutMs: 10_000 })]
  ])('forces a worker its delivered graceful signal did not end once the close time passes: %s', async (_name, stop) => {
    const handle = new WorkerHandle('shell', 'agent-a', 'pty')
    const signals: OwnedTreeSignal[] = []
    const controller = new ProcessLifecycleController('pty', {
      gracefulCloseMs: 50,
      async signal(_pid, mode) {
        signals.push(mode)
        if (mode === 'kill') setTimeout(() => { handle.recordExit(1, null); handle.recordClose() }, 10)
      }
    })
    controller.track({ id: 'shell', agentId: 'agent-a', kind: 'pty', pid: 4_242, handle, signaled: false })
    const startedAt = Date.now()
    await stop(controller)
    expect(Date.now() - startedAt).toBeLessThan(2_000)
    expect(signals).toEqual(['term', 'kill'])
    expect(controller.getActiveCount()).toBe(0)
  })

  it('retains ownership when individual forced termination has no exit proof', async () => {
    const controller = new ProcessLifecycleController('pty', { signal() {} })
    const handle = new WorkerHandle('stuck', 'agent-a', 'pty')
    controller.track({ id: 'stuck', agentId: 'agent-a', kind: 'pty', pid: undefined, handle, signaled: false })
    await expect(controller.stopWorker('stuck', { timeoutMs: 120 })).rejects.toMatchObject({
      code: 'shutdown_timeout', remaining: [expect.objectContaining({ id: 'stuck', alive: true, closed: false })]
    })
    expect(handle.exit).toBeUndefined()
    expect(controller.getActiveCount()).toBe(1)
    handle.recordExit(0, null); handle.recordClose()
    await controller.stopWorker('stuck', { timeoutMs: 120 })
    expect(controller.getActiveCount()).toBe(0)
  })
})
