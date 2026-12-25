/**
 * A service that holds the home with its process alive but answers nothing (its main thread is stuck: a deadlock, a
 * native hang, an endless loop) is replaced by the app: asked to stop, ended when it outlives the stop, and a new one
 * started. That holds both when the app is reconnecting (handshakes go unanswered: before, it retried "Hello timeout"
 * for as long as the stuck process lived) and when the app is still connected (an idle connection is probed, and the
 * probes go unanswered: before, the window just sat there). A service that is only slow, briefly busy, just
 * restarted, or run by the dev script or a test is never replaced, and a connection with traffic is never probed.
 *
 * Real services run in this process. The lease names an endpoint in front of each real one that passes the connection
 * on, holds new connections without an answer and drops everything the service sends on open ones (stuck), or passes
 * it on late. How the app starts a service is replaced, so the "new" one is another in-process service over the same
 * home; ending the stuck process is scripted (it stops the service).
 */

import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { GuiMmsController, type GuiMmsControllerOptions } from '../src/main/mms/GuiMmsController'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { clearStopRequest, readStopRequest } from '../src/cli/mmsRuntime'
import { readOwnerRecord } from '../src/mms/ownership/MmsOwnerLease'

vi.setConfig({ testTimeout: 60_000 })

/** Short enough for a test, long enough for an in-process service to answer a handshake through the front. */
const HELLO_MS = 300
/** Three unanswered handshakes (about 900 ms from the first one's start) pass it; two do not. */
const AFTER_MS = 700
const GRACE_MS = 300
/** A connected service idle this long is probed; the probe waits this long for a reply. */
const PROBE_IDLE_MS = 200
const PROBE_TIMEOUT_MS = 300

type FrontMode = 'pass' | 'stuck' | { lateMs: number }

/** The endpoint the lease names, in front of a real service's server. */
class Front {
  mode: FrontMode = 'pass'
  private readonly sockets = new Set<Socket>()
  private server: Server | null = null

  constructor(private readonly target: string, readonly path: string) {}

  listen(): Promise<void> {
    const server = createServer((client) => {
      this.sockets.add(client)
      client.on('error', () => undefined)
      client.on('close', () => this.sockets.delete(client))
      if (this.mode === 'stuck') return
      const upstream = createConnection(this.target)
      this.sockets.add(upstream)
      upstream.on('error', () => client.destroy())
      upstream.on('close', () => { this.sockets.delete(upstream); client.destroy() })
      client.on('close', () => upstream.destroy())
      client.pipe(upstream)
      // What the service sends: passed on, passed on late (in order), or dropped while it is stuck.
      upstream.on('data', (chunk: Buffer) => {
        const mode = this.mode
        if (mode === 'stuck') return
        if (mode === 'pass') client.write(chunk)
        else setTimeout(() => { if (!client.destroyed) client.write(chunk) }, mode.lateMs)
      })
    })
    this.server = server
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.path, () => resolve())
    })
  }

  /** Closes every connection through it, as a service that went away would. */
  drop(): void {
    for (const socket of this.sockets) socket.destroy()
  }

  async close(): Promise<void> {
    this.drop()
    const server = this.server
    this.server = null
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

interface Service {
  token: string
  front: Front
  stopped: boolean
  /** Sends an event to every subscribed connection, as a service at work does. */
  emit(type: string): void
  stop(): Promise<void>
}

describe('a service that stops answering', () => {
  const homes: string[] = []
  const services: Service[] = []
  const controllers: GuiMmsController[] = []
  let fronts = 0

  const newHome = (): string => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-unresp-'))
    homes.push(home)
    process.env.MOUSSE_HOME = home
    return home
  }

  /** A real service holding the home, reached through a front. */
  const startService = async (home: string): Promise<Service> => {
    const mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'daemon' })
    await mms.start()
    const token = mms.getOwnerLease()!.owner.token
    const server = new MmsProtocolServer({ mms, ownerToken: token, version: 'test' })
    const endpoint = await server.start()
    fronts += 1
    const frontPath = process.platform === 'win32'
      ? `\\\\.\\pipe\\mousse-unresp-${process.pid}-${fronts}`
      : join(home, `front-${fronts}.sock`)
    const front = new Front(endpoint, frontPath)
    await front.listen()
    mms.getOwnerLease()!.setEndpoint(frontPath)
    const service: Service = {
      token,
      front,
      stopped: false,
      emit(type) {
        ;(server as unknown as { emitToSubscribers: (event: unknown) => void }).emitToSubscribers({ kind: 'event', type, data: {} })
      },
      async stop() {
        if (service.stopped) return
        service.stopped = true
        await front.close()
        await server.stop()
        await mms.stop()
      }
    }
    services.push(service)
    return service
  }

  /** Stops the service once a stop request names it, as its watchdog thread does while its main thread is stuck. */
  const obeysStopRequests = (home: string, service: Service): void => {
    const timer = setInterval(() => {
      if (!readStopRequest(home, service.token)) return
      clearInterval(timer)
      void service.stop()
    }, 20)
  }

  const app = (home: string, opts: GuiMmsControllerOptions = {}) => {
    const log: Array<{ event: string; fields: Record<string, unknown> }> = []
    const ended: number[] = []
    const started: Service[] = []
    let stuck: Service | null = null
    const stopRequestedBeforeEnd: boolean[] = []
    const gui = new GuiMmsController({
      homeDir: home,
      reconnectBaseMs: 10,
      helloTimeoutMs: HELLO_MS,
      ...opts,
      unresponsiveService: {
        afterMs: AFTER_MS,
        stopGraceMs: GRACE_MS,
        // Probes stay off unless a test is about them: they would add to the handshake rows' traffic.
        probeIdleMs: 60_000,
        probeTimeoutMs: PROBE_TIMEOUT_MS,
        endProcess: async (pid) => {
          ended.push(pid)
          stopRequestedBeforeEnd.push(stuck !== null && readStopRequest(home, stuck.token) !== null)
          await stuck?.stop()
        },
        ...opts.unresponsiveService
      }
    })
    controllers.push(gui)
    gui.setConnectionLog({ write: (event, fields = {}) => void log.push({ event, fields }) })
    gui.on('error', () => undefined)
    const spawn = vi.spyOn(gui as unknown as { spawnDaemon: () => Promise<unknown> }, 'spawnDaemon').mockImplementation(async () => {
      const service = await startService(home)
      started.push(service)
      return { exitCode: null, signalCode: null }
    })
    const probes = vi.spyOn(LocalMmsClient.prototype, 'request')
    return {
      gui,
      log,
      ended,
      /** Probes sent so far (`health` reads; the app sends no other `health`). */
      probes: () => probes.mock.calls.filter(([method]) => method === 'health').length,
      started,
      spawn,
      stopRequestedBeforeEnd,
      events: () => log.map((line) => line.event),
      /** The service whose process is ended when it outlives the stop. */
      endsProcessOf: (service: Service) => { stuck = service }
    }
  }

  /** One start of the app (a window's request, or Mousse opened again) that fails at the handshake. */
  const failedStart = async (gui: GuiMmsController): Promise<void> => {
    await expect(gui.start()).rejects.toMatchObject({ code: 'hello_timeout' })
  }

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const gui of controllers.splice(0)) await gui.stop().catch(() => undefined)
    for (const service of services.splice(0)) await service.stop().catch(() => undefined)
    delete process.env.MOUSSE_HOME
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  })

  describe('a window that opens meanwhile', () => {
    /** Slow, not stuck: the service is never replaced here. */
    const slow = { unresponsiveService: { afterMs: 60_000 } }
    const windowSender = () => Object.assign(new EventEmitter(), { id: 71, isDestroyed: () => false }) as unknown as WebContents
    const failures = (log: Array<{ event: string }>) => log.filter((line) => line.event === 'service.failed').length

    it('waits while the app tries again by itself, and opens once the service answers', async () => {
      const home = newHome()
      const service = await startService(home)
      service.front.mode = 'stuck'
      const a = app(home, slow)
      const opened = vi.fn()
      const refused = vi.fn()
      void a.gui.prepareWindow(windowSender()).then(opened, refused)
      await vi.waitFor(() => expect(failures(a.log)).toBeGreaterThanOrEqual(2), { timeout: 5_000 })
      expect(refused).not.toHaveBeenCalled()
      expect(opened).not.toHaveBeenCalled()

      service.front.mode = 'pass'
      await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(1), { timeout: 5_000 })
      expect(refused).not.toHaveBeenCalled()
    })

    it.each(['before the window is connected', 'once the window is connected'])('waits too when the service goes quiet %s', async (when) => {
      const home = newHome()
      const service = await startService(home)
      const a = app(home, { ...slow, requestTimeoutMs: HELLO_MS })
      await a.gui.start()
      const sender = windowSender()
      if (when === 'once the window is connected') await a.gui.prepareWindow(sender)
      service.front.mode = 'stuck'
      const refused = vi.fn()
      const listed = a.gui.runWithSender(sender, () => a.gui.untilAnswered(() => a.gui.request('profiles.list')))
      listed.catch(refused)
      await new Promise((resolve) => setTimeout(resolve, HELLO_MS * 3))
      expect(refused).not.toHaveBeenCalled()
      service.front.mode = 'pass'
      await expect(listed).resolves.toMatchObject({ profiles: expect.any(Array) })
    })

    it('is told at once what the service refuses', async () => {
      const home = newHome()
      await startService(home)
      const a = app(home, slow)
      const ask = vi.fn(() => a.gui.request('profiles.bind', { profile: 'none' }))
      await expect(a.gui.runWithSender(windowSender(), () => a.gui.untilAnswered(ask))).rejects.toThrow()
      expect(ask).toHaveBeenCalledTimes(1)
    })

    it('is told once the app gave up, and opens when it is asked again', async () => {
      const home = newHome()
      const service = await startService(home)
      service.front.mode = 'stuck'
      const a = app(home, { ...slow, maxReconnectAttempts: 2 })
      const sender = windowSender()
      await expect(a.gui.runWithSender(sender, () => a.gui.untilAnswered(() => a.gui.prepareWindow(sender)))).rejects.toMatchObject({ code: 'hello_timeout' })
      // The first start and both tries after it.
      expect(failures(a.log)).toBeGreaterThanOrEqual(3)
      service.front.mode = 'pass'
      await expect(a.gui.prepareWindow(sender)).resolves.toMatchObject({ profileId: expect.any(String) })
    })

    it('tries at once when the person clicks Retry between two tries', async () => {
      const home = newHome()
      const service = await startService(home)
      service.front.mode = 'stuck'
      const a = app(home, { ...slow, reconnectBaseMs: 60_000 })
      const sender = windowSender()
      const opening = a.gui.prepareWindow(sender)
      await vi.waitFor(() => expect(a.log.map((line) => line.event)).toContain('service.reconnect-scheduled'), { timeout: 5_000 })
      service.front.mode = 'pass'
      const since = Date.now()
      a.gui.notePersonInput(sender.id)
      await a.gui.prepareWindow(sender)
      await expect(opening).resolves.toMatchObject({ profileId: expect.any(String) })
      expect(Date.now() - since).toBeLessThan(5_000)
    })

    it('holds up no quit', async () => {
      const home = newHome()
      const service = await startService(home)
      service.front.mode = 'stuck'
      const a = app(home, { ...slow, reconnectBaseMs: 60_000 })
      const refused = vi.fn()
      void a.gui.prepareWindow(windowSender()).catch(refused)
      await vi.waitFor(() => expect(failures(a.log)).toBe(1), { timeout: 5_000 })
      const since = Date.now()
      await a.gui.stop()
      expect(Date.now() - since).toBeLessThan(2_000)
      expect(refused).toHaveBeenCalledTimes(1)
    })
  })

  it('is replaced while the app reconnects: asked to stop, ended when it stays, and a new service serves the app', async () => {
    const home = newHome()
    const stuck = await startService(home)
    const stuckPid = readOwnerRecord(home)!.pid
    const a = app(home)
    a.endsProcessOf(stuck)
    await a.gui.start()

    // Its main thread stops: the connection drops, and every handshake after that is accepted and never answered.
    stuck.front.mode = 'stuck'
    stuck.front.drop()

    await vi.waitFor(() => {
      expect(a.events()).toContain('service.restored')
      expect(a.gui.connectionState).toBe('ready')
    }, { timeout: 20_000, interval: 50 })

    // The process that never answered was the one ended, after it was asked to stop, and only once.
    expect(a.ended).toEqual([stuckPid])
    expect(a.stopRequestedBeforeEnd).toEqual([true])
    expect(a.spawn).toHaveBeenCalledTimes(1)
    expect(readOwnerRecord(home)?.token).toBe(a.started[0]!.token)
    const events = a.events()
    const unresponsive = events.indexOf('service.unresponsive')
    expect(unresponsive).toBeGreaterThan(-1)
    expect(events.indexOf('service.ending')).toBeGreaterThan(unresponsive)
    expect(events.indexOf('service.replaced')).toBeGreaterThan(events.indexOf('service.ending'))
    expect(events.lastIndexOf('service.connected')).toBeGreaterThan(events.indexOf('service.replaced'))
    const noted = a.log.find((line) => line.event === 'service.unresponsive')!.fields
    expect(noted.attempts).toBeGreaterThanOrEqual(3)
    expect(noted.unansweredMs).toBeGreaterThanOrEqual(AFTER_MS)
    expect(a.log.find((line) => line.event === 'service.replaced')?.fields).toMatchObject({ ended: true })

    // The new service answers.
    await expect(a.gui.request('profiles.status', {})).resolves.toBeDefined()
  })

  /** Takes back every stop it may (`unresponsive`), as a service whose main thread runs does; says how many. */
  const takesStopsBack = (home: string, service: Service, after: () => boolean = () => true) => {
    const taken = { count: 0 }
    const timer = setInterval(() => {
      if (service.stopped) return clearInterval(timer)
      if (readStopRequest(home, service.token)?.reason !== 'unresponsive' || !after()) return
      clearStopRequest(home, service.token)
      taken.count += 1
    }, 20)
    return taken
  }

  it('runs, takes its stop back and still answers nothing: the next stop stands, and it is replaced', async () => {
    const home = newHome()
    const stuck = await startService(home)
    const a = app(home, { unresponsiveService: { stopGraceMs: 1_000 } })
    a.endsProcessOf(stuck)
    await a.gui.start()
    const taken = takesStopsBack(home, stuck)
    stuck.front.mode = 'stuck'
    stuck.front.drop()

    await vi.waitFor(() => expect(a.events()).toContain('service.restored'), { timeout: 20_000, interval: 50 })
    expect(taken.count).toBe(1)
    expect(a.events().filter((event) => event === 'service.unresponsive')).toHaveLength(2)
    expect(a.spawn).toHaveBeenCalledTimes(1)
    expect(readOwnerRecord(home)?.token).toBe(a.started[0]!.token)
  })

  it('is kept when the app itself was held past the limit: only the time the app ran counts', async () => {
    const home = newHome()
    const service = await startService(home)
    const a = app(home, { unresponsiveService: { stopGraceMs: 3_000 } })
    a.endsProcessOf(service)
    await a.gui.start()
    service.front.mode = 'stuck'
    service.front.drop()
    await vi.waitFor(() => expect(a.events()).toContain('service.unresponsive'), { timeout: 20_000, interval: 5 })

    // The app wakes up an hour later by the clock, and the service a moment after it.
    const now = Date.now
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 60 * 60_000)
    const woke = now()
    takesStopsBack(home, service, () => {
      if (now() - woke < 500) return false
      service.front.mode = 'pass'
      return true
    })
    await vi.waitFor(() => expect(a.gui.connectionState).toBe('ready'), { timeout: 20_000, interval: 50 })
    expect(a.events()).toContain('service.answers-again')
    expect(a.ended).toEqual([])
    expect(a.spawn).not.toHaveBeenCalled()
  })

  const probing = { unresponsiveService: { probeIdleMs: PROBE_IDLE_MS } }

  /**
   * Each row: a service that leaves handshakes unanswered for a while but must be kept. `run` drives the app; nothing
   * may be asked to stop, ended or started, and the service that held the home at the end still holds it.
   */
  const kept: Array<{
    name: string
    opts?: GuiMmsControllerOptions
    run: (ctx: { home: string; gui: GuiMmsController; service: Service; setService: (s: Service) => void }) => Promise<void>
  }> = [
    {
      name: 'slow to start: handshakes go unanswered, but for less than the minute',
      opts: { unresponsiveService: { afterMs: 60_000 } },
      run: async ({ gui }) => {
        for (let i = 0; i < 4; i += 1) await failedStart(gui)
      }
    },
    {
      name: 'briefly busy: an answer in time between unanswered handshakes starts the count again',
      run: async ({ gui, service }) => {
        await failedStart(gui)
        await failedStart(gui)
        service.front.mode = { lateMs: HELLO_MS / 3 }
        await gui.start()
        await gui.stop()
        service.front.mode = 'stuck'
        await failedStart(gui)
        await failedStart(gui)
      }
    },
    {
      name: 'restarted meanwhile: a different service holds the home, so its count starts again',
      run: async ({ home, gui, service, setService }) => {
        await failedStart(gui)
        await failedStart(gui)
        await service.stop()
        const next = await startService(home)
        next.front.mode = 'stuck'
        setService(next)
        await failedStart(gui)
      }
    },
    {
      name: 'run by the dev script (managed)',
      opts: { managedDaemon: true },
      run: async ({ gui }) => {
        for (let i = 0; i < 4; i += 1) await failedStart(gui)
      }
    },
    {
      name: 'auto-start off (tests)',
      opts: { disableAutoStart: true },
      run: async ({ gui }) => {
        for (let i = 0; i < 4; i += 1) await failedStart(gui)
      }
    }
  ]

  it.each(kept)('is kept when $name', async ({ opts, run }) => {
    const home = newHome()
    let service = await startService(home)
    service.front.mode = 'stuck'
    const a = app(home, opts)
    a.endsProcessOf(service)

    await run({ home, gui: a.gui, service, setService: (next) => { service = next; a.endsProcessOf(next) } })

    expect(readStopRequest(home, service.token)).toBeNull()
    expect(a.ended).toEqual([])
    expect(a.spawn).not.toHaveBeenCalled()
    expect(readOwnerRecord(home)?.token).toBe(service.token)
    expect(a.events()).not.toContain('service.unresponsive')
  })
})
