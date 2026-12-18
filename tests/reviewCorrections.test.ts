/**
 * Independent final-review corrections: service cleanup, agent/task events,
 * projects/threads fan-out, daemon.shutdown, activity map.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { createConnection } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sendDaemonStop, shutdownDaemonLifecycle, type DaemonLifecycleState } from '../src/cli/daemonShutdown'
import { getMmsRuntimePath, readStopRequest } from '../src/cli/mmsRuntime'
import { resolveLocalEndpoint } from '../src/mms/protocol/endpoint'
import type { MousseMainService as MmsInstance } from '../src/cli/contract'
import { acquireMmsOwnerLease, getMmsOwnerPath, resolveOwnerStatus } from '../src/mms/ownership/MmsOwnerLease'
import { runDaemonForeground } from '../src/cli/commands/service'

describe('Review: daemon.shutdown shared implementation', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-shutdown-'))
    process.env.MOUSSE_HOME = home
  })

  afterEach(() => {
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    delete process.env.MOUSSE_HOME
  })

  it('a second shutdown waits until the first one has stopped the service', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let mmsStopped = false
    const state: DaemonLifecycleState = {
      homeDir: home,
      mms: {
        stop: async () => {
          await gate
          mmsStopped = true
        }
      } as unknown as MmsInstance,
      protocolServer: null,
      ownerToken: null,
      runtimeWritten: false,
      pollStop: null,
      shuttingDown: false
    }
    const first = shutdownDaemonLifecycle(state)
    let secondDone = false
    const second = shutdownDaemonLifecycle(state).then(() => {
      secondDone = true
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(secondDone).toBe(false)
    release()
    await Promise.all([first, second])
    expect(mmsStopped).toBe(true)
    expect(state.mms).toBeNull()
  })

  it("a drain that outlasts the stop's deadline is waited for, with the service kept, before teardown ends", async () => {
    let attempts = 0
    let finishDrain!: () => void
    const drain = new Promise<void>((resolve) => { finishDrain = resolve })
    const busy = Object.assign(new Error('Profile work is still draining'), { code: 'profile_busy' })
    const mms = {
      stop: async () => {
        attempts += 1
        // The installation's stop gives up waiting after its deadline; the drain itself goes on.
        if (attempts === 1) throw new AggregateError([busy], 'Failed to stop installation services')
        await drain
      }
    } as unknown as MmsInstance
    const state: DaemonLifecycleState = {
      homeDir: home,
      mms,
      protocolServer: null,
      ownerToken: null,
      runtimeWritten: false,
      pollStop: null,
      shuttingDown: false,
      drainWait: { retryDelayMs: 5, stuckAfterMs: 60_000 }
    }
    let done = false
    const teardown = shutdownDaemonLifecycle(state).then(() => { done = true })
    await vi.waitFor(() => expect(attempts).toBe(2))
    expect(done).toBe(false)
    expect(state.mms).toBe(mms)
    finishDrain()
    await teardown
    expect(state.mms).toBeNull()
  })

  it('a stop reaches a daemon whose lease is unreadable for a moment while it is rewritten', async () => {
    const lease = acquireMmsOwnerLease(home, { kind: 'daemon' })
    try {
      const path = getMmsOwnerPath(home)
      const contents = readFileSync(path, 'utf-8')
      // Mid-write: the file is there, its contents are not yet.
      writeFileSync(path, '')
      const sending = sendDaemonStop(home, { reason: 'unit', intervalMs: 20 })
      await new Promise((resolve) => setTimeout(resolve, 100))
      writeFileSync(path, contents)
      expect(await sending).toMatchObject({ kind: 'running', token: lease.owner.token })
      expect(readStopRequest(home, lease.owner.token)).not.toBeNull()
    } finally {
      lease.release()
    }
  })
})

/** Resolves true when something accepts connections at the endpoint. */
function endpointAccepts(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

describe('Review: service startup fault cleanup', () => {
  let home: string

  afterEach(() => {
    try {
      if (home) rmSync(home, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    delete process.env.MOUSSE_HOME
  })

  for (const failAfter of ['protocol-start', 'set-endpoint', 'runtime-publish'] as const) {
    it(`releases owner lease after ${failAfter} failure`, async () => {
      home = mkdtempSync(join(tmpdir(), `mousse-fault-${failAfter}-`))
      process.env.MOUSSE_HOME = home
      const state = await runDaemonForeground({
        homeDir: home,
        failAfter,
        skipSignals: true,
        onLog: () => undefined
      })
      expect(state.shuttingDown).toBe(true)
      expect(state.mms).toBeNull()
      expect(state.protocolServer).toBeNull()
      const owner = resolveOwnerStatus(home)
      // Owner lease released by mms.stop
      expect(owner.owned).toBe(false)
    }, 60_000)
  }

  it('a stop while the owner is still being created shuts the daemon down fully', async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-stop-early-'))
    process.env.MOUSSE_HOME = home
    const stop = new AbortController()
    const running = runDaemonForeground({
      homeDir: home,
      skipSignals: true,
      stopSignal: stop.signal,
      onLog: () => undefined
    })
    // Owner creation is still pending here.
    stop.abort()
    const state = await running
    try {
      expect(state.shuttingDown).toBe(true)
      expect(state.mms).toBeNull()
      expect(state.protocolServer).toBeNull()
      expect(state.pollStop).toBeNull()
      expect(existsSync(getMmsRuntimePath(home))).toBe(false)
      expect(resolveOwnerStatus(home).owned).toBe(false)
      expect(await endpointAccepts(resolveLocalEndpoint(home).path)).toBe(false)
    } finally {
      if (state.pollStop) clearInterval(state.pollStop)
      await state.protocolServer?.stop().catch(() => undefined)
      await state.mms?.stop().catch(() => undefined)
    }
  }, 60_000)
})
