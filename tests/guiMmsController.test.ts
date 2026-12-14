/**
 * Phase 3: GUI MMS client lifecycle against a local protocol server.
 * Electron does not own MMS; controller is a client only.
 */

import { mkdtempSync, rmSync } from 'fs'
import { createServer, type Socket } from 'node:net'
import { FrameDecoder, encodeFrame } from '../src/mms/protocol/framing'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PiCatalogOverlay } from '../src/mms/providers/piCatalogOverlay'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { GuiMmsController } from '../src/main/mms/GuiMmsController'
import { BOT_FILES_UNAVAILABLE } from '../src/main/ipc/botFilesScope'
import type { LocalMmsClient } from '../src/mms/protocol/client'
import { publishOwnRuntimeRecord } from '../src/cli/mmsRuntime'
import { PresentationState } from '../src/main/mms/PresentationState'
import { bridgeProtocolEvent, broadcastThreadSnapshot } from '../src/main/mms/protocolEventBridge'
import { FILES_BOT_HOME_CAPABILITY, MMS_PROTOCOL_VERSION, type ProtocolEvent } from '../src/mms/protocol/types'
import { bootstrapPresentation } from '../src/main/ipc/registerGuiIpc'
import { scriptTurns } from './net/bridge/hub/fixture'

describe('GuiMmsController lifecycle', () => {
  let home: string
  let mms: MousseMainService
  let server: MmsProtocolServer
  let ownerToken: string
  let endpoint: string

  beforeEach(async () => {
    // The Pi model catalogue refresh a started service begins reaches npm and jsdelivr; these tests are about the
    // service and its windows, and a late HTTP/2 idle timeout from those fetches fails whichever test runs then.
    vi.spyOn(PiCatalogOverlay.prototype, 'refresh').mockResolvedValue(false)
    home = mkdtempSync(join(tmpdir(), 'mousse-gui-'))
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({
      homeDir: home,
      headless: true,
      ownerKind: 'daemon'
    })
    await mms.start()
    ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    endpoint = await server.start()
    // Publish endpoint like production daemon
    mms.getOwnerLease()?.setEndpoint(endpoint)
  })

  afterEach(async () => {
    await server.stop()
    await mms.stop()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  it("checks a bot files call on the window's own connection, and again on the one that replaces it", async () => {
    const gui = new GuiMmsController({homeDir:home,disableAutoStart:true,endpointOverride:endpoint,ownerTokenOverride:ownerToken})
    const sender = Object.assign(new EventEmitter(), {id:988,isDestroyed:()=>false}) as unknown as WebContents
    await gui.start()
    try {
      await gui.prepareWindow(sender)
      const internals = gui as unknown as {windowSessions:Map<number,{client:LocalMmsClient}>}
      const older = internals.windowSessions.get(sender.id)!.client
      // The base connection still names the capability; the window's own connection is to a service without it.
      expect(gui.hello?.capabilities).toContain(FILES_BOT_HOME_CAPABILITY)
      const olderHello = vi.spyOn(older, 'hello', 'get').mockReturnValue({ ...older.hello!, capabilities: older.hello!.capabilities.filter(c => c !== FILES_BOT_HOME_CAPABILITY) })
      const sent = vi.spyOn(older, 'request')
      const scope = { threadId: 'home-1', botId: 'bot-1' }
      const asWindow = <T,>(run: () => Promise<T>) => gui.runWithSender(sender, run)
      await expect(asWindow(() => gui.request('files.root', scope))).rejects.toThrow(BOT_FILES_UNAVAILABLE)
      await expect(asWindow(() => gui.readThreadEditorFile({ ...scope, path: 'a.md' }, '/x'))).rejects.toThrow(BOT_FILES_UNAVAILABLE)
      await expect(asWindow(() => gui.writeThreadEditorFile({ ...scope, path: 'a.md', content: 'x' }, '/x'))).rejects.toThrow(BOT_FILES_UNAVAILABLE)
      expect(sent).not.toHaveBeenCalled()
      // Bot calls that are not the Files panel's still go to this service, whatever it names (only the client call is stubbed).
      sent.mockImplementation(async () => ({ ok: true }) as never)
      for (const method of ['bots.get', 'bots.chat.list', 'bots.browser.get', 'bots.files.list', 'pty.bot.create']) {
        await expect(asWindow(() => gui.request(method, { botId: 'bot-1' })), method).resolves.toEqual({ ok: true })
        expect(sent.mock.calls.some(([called]) => called === method), method).toBe(true)
      }
      sent.mockRestore()
      // A legacy call on the same connection is unchanged.
      await expect(asWindow(() => gui.request('profiles.status'))).resolves.toBeTruthy()
      // The connection is lost; the one opened in its place has its own hello, and only that is asked.
      olderHello.mockRestore()
      await older.close()
      await expect(asWindow(() => gui.request('files.root', scope))).rejects.toMatchObject({ code: 'bot_files_unavailable' })
      expect(internals.windowSessions.get(sender.id)!.client).not.toBe(older)
    } finally { await gui.stop() }
  })

  it('hides applet owner bindings throughout overlapping profile transitions', async () => {
    const gui = new GuiMmsController({homeDir:home,disableAutoStart:true,endpointOverride:endpoint,ownerTokenOverride:ownerToken})
    const sender = Object.assign(new EventEmitter(), {id:987,isDestroyed:()=>false}) as unknown as WebContents
    await gui.start()
    try {
      const binding = await gui.prepareWindow(sender)
      const internals = gui as unknown as {windowSessions:Map<number,{client:{request:(method:string,params?:unknown)=>Promise<unknown>}}>}
      const client=internals.windowSessions.get(sender.id)!.client
      const original=client.request.bind(client)
      const releases:Array<()=>void>=[]
      vi.spyOn(client,'request').mockImplementation(async (method,params)=>{
        if(method==='profiles.bind')await new Promise<void>(resolve=>releases.push(resolve))
        return original(method,params)
      })
      const events=vi.fn();gui.on('window-profile-changing',events)
      const first=gui.runWithSender(sender,()=>gui.request('profiles.bind',{profile:binding.profileId}))
      const second=gui.runWithSender(sender,()=>gui.request('profiles.bind',{profile:binding.profileId}))
      await vi.waitFor(()=>expect(releases).toHaveLength(2))
      expect(gui.getWindowBindingForSender(sender.id)).toBeNull()
      releases[0]();await first
      expect(gui.getWindowBindingForSender(sender.id)).toBeNull()
      releases[1]();await second
      expect(gui.getWindowBindingForSender(sender.id)?.profileId).toBe(binding.profileId)
      expect(events).toHaveBeenCalledTimes(4)
    } finally {await gui.stop()}
  })

  it('opens a window with its gap flag set once the service ring has wrapped; its snapshot clears the flag when it starts and restores it on failure', async () => {
    const gui = new GuiMmsController({homeDir:home,disableAutoStart:true,endpointOverride:endpoint,ownerTokenOverride:ownerToken})
    const sender = Object.assign(new EventEmitter(), {id:988,isDestroyed:()=>false}) as unknown as WebContents
    await gui.start()
    try {
      const thread = await gui.request<{ thread: { id: string } }>('threads.create', { name: 'Gap' })
      // More events than the replay ring holds: a window that subscribes from 0 is told about a gap.
      const ring = (server as unknown as {ringFor:(profileId:string)=>{push:(type:string,data:unknown)=>unknown}}).ringFor(mms.profileId)
      for (let i = 0; i < 600; i += 1) ring.push('test.filler', { i })
      await gui.prepareWindow(sender)
      const internals = gui as unknown as {windowSessions:Map<number,{client:import('../src/mms/protocol/client').LocalMmsClient}>}
      const client = internals.windowSessions.get(sender.id)!.client
      expect(client.requiresResnapshot).toBe(true)
      // While the flag is set, every event asks for a snapshot.
      const resnapshots = vi.fn(); gui.on('window-resnapshot', resnapshots)
      await gui.runWithSender(sender, () => gui.request('threads.rename', { threadId: thread.thread.id, name: 'Gap 2' }))
      await vi.waitFor(() => expect(resnapshots).toHaveBeenCalled())

      const snapshot = gui.snapshotThreadForSender(sender.id, thread.thread.id)
      expect(client.requiresResnapshot).toBe(false)
      await snapshot
      expect(client.requiresResnapshot).toBe(false)

      client.markResnapshotNeeded()
      await expect(gui.snapshotThreadForSender(sender.id, 'missing-thread')).rejects.toThrow()
      expect(client.requiresResnapshot).toBe(true)
    } finally {await gui.stop()}
  })

  it('a window whose connection is replaced shows the daemon its thread again, so the idle thread stays loaded', async () => {
    const gui = new GuiMmsController({ homeDir: home, disableAutoStart: true, endpointOverride: endpoint, ownerTokenOverride: ownerToken })
    const sender = Object.assign(new EventEmitter(), { id: 989, isDestroyed: () => false }) as unknown as WebContents
    await gui.start()
    try {
      const { thread } = await gui.request<{ thread: { id: string } }>('threads.create', { name: 'Shown' })
      expect(mms.threads.usesThreadDb(thread.id)).toBe(true)
      // Loaded and idle: nothing but the window keeps it.
      mms.orchestrator.getOrCreateSession(thread.id)
      let clock = Date.now()
      mms.orchestrator.residency.now = () => clock
      let shown: string | null = null
      gui.setShownThreadSource(() => shown ? [shown] : [])
      const internals = gui as unknown as { windowSessions: Map<number, { client: import('../src/mms/protocol/client').LocalMmsClient }> }

      // The window selects the thread, as `threads:select` does.
      await gui.prepareWindow(sender)
      shown = thread.id
      await gui.runWithSender(sender, () => gui.request('threads.focus', { threadId: thread.id, focused: true }))
      await vi.waitFor(() => expect(mms.orchestrator.releaseHoldReason(thread.id)).toBe('shown in a window'))

      // The window's connection drops (a daemon restart or a lost connection): the daemon forgets what it showed.
      await internals.windowSessions.get(sender.id)!.client.close()
      await vi.waitFor(() => expect(mms.orchestrator.releaseHoldReason(thread.id)).toBeUndefined())
      // The window's next request opens a replacement connection. Nothing was selected again.
      await gui.runWithSender(sender, () => gui.request('health'))
      await vi.waitFor(() => expect(mms.orchestrator.releaseHoldReason(thread.id)).toBe('shown in a window'))
      clock += 60 * 60_000
      expect(mms.orchestrator.residency.sweepNow()).toEqual([])
      expect(mms.orchestrator.hasSession(thread.id)).toBe(true)

      // Control: a window that shows nothing does not hold it, and the idle thread is released.
      shown = null
      await internals.windowSessions.get(sender.id)!.client.close()
      await gui.runWithSender(sender, () => gui.request('health'))
      await vi.waitFor(() => expect(mms.orchestrator.releaseHoldReason(thread.id)).toBeUndefined())
      // A window leaving a thread is a use: it goes once idle for the full time after that.
      clock += 60 * 60_000
      expect(mms.orchestrator.residency.sweepNow()).toEqual([thread.id])
    } finally { await gui.stop() }
  })

  it("reads every thread's status for a window whose replay no longer holds it; with no thread open the read ends the gap", async () => {
    const gui = new GuiMmsController({homeDir:home,disableAutoStart:true,endpointOverride:endpoint,ownerTokenOverride:ownerToken})
    const sender = Object.assign(new EventEmitter(), {id:989,isDestroyed:()=>false}) as unknown as WebContents
    await gui.start()
    try {
      const thread = await gui.request<{ thread: { id: string } }>('threads.create', { name: 'Finished' })
      // Start from a settled thread so the test can exercise recovery after its Done event leaves the ring.
      mms.threadRuntimes.setDoneDelay(0)
      mms.threadRuntimes.setActivity(thread.thread.id, 'completed')
      // A long reply's events push the last status out of the replay ring.
      const ring = (server as unknown as {ringFor:(profileId:string)=>{push:(type:string,data:unknown)=>unknown}}).ringFor(mms.profileId)
      for (let i = 0; i < 600; i += 1) ring.push('test.filler', { i })
      const replayed: string[] = []
      gui.on('window-event', ({ event }: { event: { type: string } }) => { replayed.push(event.type) })
      await gui.prepareWindow(sender)
      expect(replayed.filter((type) => type === 'activity' || type === 'activity.snapshot')).toEqual([])

      const internals = gui as unknown as {windowSessions:Map<number,{client:import('../src/mms/protocol/client').LocalMmsClient}>}
      const client = internals.windowSessions.get(sender.id)!.client
      expect(client.requiresResnapshot).toBe(true)
      // A read for a window with a thread open leaves the gap to that thread's snapshot.
      expect((await gui.activityForSender(sender.id)).activity).toMatchObject({ [thread.thread.id]: 'completed' })
      expect(client.requiresResnapshot).toBe(true)
      expect((await gui.activityForSender(sender.id, true)).activity).toMatchObject({ [thread.thread.id]: 'completed' })
      expect(client.requiresResnapshot).toBe(false)

      // A failed read keeps the gap.
      client.markResnapshotNeeded()
      vi.spyOn(client, 'request').mockRejectedValueOnce(new Error('lost'))
      await expect(gui.activityForSender(sender.id, true)).rejects.toThrow('lost')
      expect(client.requiresResnapshot).toBe(true)
    } finally {await gui.stop()}
  })

  it('connects when daemon is already running (no ownership)', async () => {
    const gui = new GuiMmsController({
      homeDir: home,
      disableAutoStart: true,
      endpointOverride: endpoint,
      ownerTokenOverride: ownerToken
    })
    const hello = await gui.start()
    expect(hello.instanceId).toBeTruthy()
    expect(gui.connected).toBe(true)
    const health = await gui.request<{ ok: boolean }>('health')
    expect(health.ok).toBe(true)
    await gui.stop()
    // Daemon still serves
    expect(server.endpoint).toBeTruthy()
  })

  it('a reconnect that fires while the first start waits for the service joins it: one service, one connection', async () => {
    // A request made before the first start (the memory monitor reads its state when IPC registers) schedules a
    // reconnect; its timer fires while start() is still waiting for the service it spawned.
    const cold = mkdtempSync(join(tmpdir(), 'mousse-gui-cold-'))
    const gui = new GuiMmsController({ homeDir: cold, reconnectBaseMs: 1, requestTimeoutMs: 5_000 })
    const internals = gui as unknown as {
      spawnDaemon(): Promise<unknown>
      waitForSpawnedDaemon(child: unknown): Promise<unknown>
      connectOnce(): Promise<unknown>
      scheduleReconnect(reason: string): void
      reconnectTimer: unknown
      client: unknown
      lastHello: unknown
      setState(state: string): void
    }
    let publish!: () => void
    const published = new Promise<void>((done) => { publish = done })
    const spawn = vi.spyOn(internals, 'spawnDaemon').mockImplementation(async () => ({}))
    vi.spyOn(internals, 'waitForSpawnedDaemon').mockImplementation(async () => { await published; return { pid: process.pid } })
    // Connects as the real one does: the client, its hello and the ready state.
    const connect = vi.spyOn(internals, 'connectOnce').mockImplementation(async () => {
      internals.client = { connected: true, close: async () => undefined }
      internals.lastHello = { instanceId: 'cold' }
      internals.setState('ready')
      return internals.lastHello
    })
    try {
      const first = gui.start()
      internals.scheduleReconnect('request_while_disconnected')
      await vi.waitFor(() => expect(internals.reconnectTimer).toBeNull())
      publish()
      await first
      await new Promise((done) => setTimeout(done, 20))
      expect(spawn).toHaveBeenCalledTimes(1)
      expect(connect).toHaveBeenCalledTimes(1)
    } finally {
      await gui.stop()
      rmSync(cold, { recursive: true, force: true })
    }
  })

  describe('a home whose service the systemd user unit runs (Linux)', () => {
    type Internals = { spawnDaemon(): Promise<unknown> }

    it('starts the service through the unit and connects to it, with no service of its own', async () => {
      const cold = mkdtempSync(join(tmpdir(), 'mousse-gui-unit-'))
      const unitService: Array<{ mms: MousseMainService; server: MmsProtocolServer }> = []
      const unit = {
        runsHome: vi.fn(() => true),
        // As systemd does: the unit's own service starts for that home and publishes its readiness.
        start: vi.fn(async () => {
          const service = await MousseMainService.create({ homeDir: cold, headless: true, ownerKind: 'daemon' })
          await service.start()
          const token = service.getOwnerLease()!.owner.token
          const unitServer = new MmsProtocolServer({ mms: service, ownerToken: token, version: 'test' })
          service.getOwnerLease()?.setEndpoint(await unitServer.start())
          unitService.push({ mms: service, server: unitServer })
          publishOwnRuntimeRecord(cold, { ownerToken: token })
          return { ok: true }
        })
      }
      const gui = new GuiMmsController({ homeDir: cold, systemdService: unit, requestTimeoutMs: 5_000 })
      const spawn = vi.spyOn(gui as unknown as Internals, 'spawnDaemon').mockRejectedValue(new Error('spawned'))
      try {
        await gui.start()
        expect(unit.runsHome).toHaveBeenCalledWith(expect.stringContaining('mousse-gui-unit-'))
        expect(unit.start).toHaveBeenCalledTimes(1)
        expect(spawn).not.toHaveBeenCalled()
        expect((await gui.request<{ ok: boolean }>('health')).ok).toBe(true)
      } finally {
        await gui.stop()
        for (const started of unitService) {
          await started.server.stop()
          await started.mms.stop()
        }
        rmSync(cold, { recursive: true, force: true })
      }
    })

    it.each([
      { row: 'no unit runs this home', runs: false, ok: true, started: 0 },
      { row: 'systemctl refuses', runs: true, ok: false, started: 1 }
    ])('$row: the app starts its own service', async ({ runs, ok, started }) => {
      const cold = mkdtempSync(join(tmpdir(), 'mousse-gui-unit-'))
      const unit = { runsHome: vi.fn(() => runs), start: vi.fn(async () => ({ ok, detail: 'Unit mousse-mms.service not found.' })) }
      const gui = new GuiMmsController({ homeDir: cold, systemdService: unit, maxReconnectAttempts: 0, requestTimeoutMs: 5_000 })
      const spawn = vi.spyOn(gui as unknown as Internals, 'spawnDaemon').mockRejectedValue(new Error('spawned'))
      try {
        await expect(gui.start()).rejects.toThrow()
        expect(unit.start).toHaveBeenCalledTimes(started)
        expect(spawn).toHaveBeenCalled()
      } finally {
        await gui.stop()
        rmSync(cold, { recursive: true, force: true })
      }
    })
  })

  it('a start made while a reconnect waits for the service joins that reconnect: one service, one connection', async () => {
    const cold = mkdtempSync(join(tmpdir(), 'mousse-gui-cold-'))
    const gui = new GuiMmsController({ homeDir: cold, reconnectBaseMs: 1, requestTimeoutMs: 5_000 })
    const internals = gui as unknown as {
      spawnDaemon(): Promise<unknown>
      waitForSpawnedDaemon(child: unknown): Promise<unknown>
      connectOnce(): Promise<unknown>
      scheduleReconnect(reason: string): void
      reconnecting: Promise<boolean> | null
      client: unknown
      lastHello: unknown
      setState(state: string): void
    }
    let publish!: () => void
    const published = new Promise<void>((done) => { publish = done })
    const spawn = vi.spyOn(internals, 'spawnDaemon').mockImplementation(async () => ({}))
    vi.spyOn(internals, 'waitForSpawnedDaemon').mockImplementation(async () => { await published; return { pid: process.pid } })
    const connect = vi.spyOn(internals, 'connectOnce').mockImplementation(async () => {
      internals.client = { connected: true, close: async () => undefined }
      internals.lastHello = { instanceId: 'cold' }
      internals.setState('ready')
      return internals.lastHello
    })
    try {
      internals.scheduleReconnect('request_while_disconnected')
      await vi.waitFor(() => expect(internals.reconnecting).not.toBeNull())
      const started = gui.start()
      publish()
      expect(await started).toEqual({ instanceId: 'cold' })
      expect(spawn).toHaveBeenCalledTimes(1)
      expect(connect).toHaveBeenCalledTimes(1)
    } finally {
      await gui.stop()
      rmSync(cold, { recursive: true, force: true })
    }
  })

  it('shares a cold base handshake across concurrent startup and window bootstrap requests', async () => {
    const gui = new GuiMmsController({ homeDir: home, disableAutoStart: true, endpointOverride: endpoint, ownerTokenOverride: ownerToken })
    const connect = vi.spyOn(gui as unknown as { connectOnce: () => Promise<unknown> }, 'connectOnce')
    const sender = Object.assign(new EventEmitter(), { id: 321, isDestroyed: () => false }) as unknown as WebContents
    try {
      const [hello, binding, status] = await Promise.all([
        gui.start(),
        gui.prepareWindow(sender),
        gui.runWithSender(sender, () => gui.request<{ binding: { profileId: string } }>('profiles.status'))
      ])
      expect(hello.instanceId).toBeTruthy()
      expect(connect).toHaveBeenCalledTimes(1)
      expect(binding.profileId).toBeTruthy()
      expect(status.binding.profileId).toBe(binding.profileId)
      expect(gui.getWindowBindingForSender(sender.id)).toEqual(binding)
    } finally { await gui.stop() }
  })

  it.each(['missing', 'malformed', 'failed'])('rejects %s capabilities from an old same-version daemon before feature calls without stopping it', async mode => {
    await server.stop()
    const requests: string[] = []
    const sockets = new Set<Socket>()
    const legacy = createServer(socket => {
      sockets.add(socket); socket.once('close', () => sockets.delete(socket))
      const decoder = new FrameDecoder()
      socket.on('data', chunk => {
        decoder.push(chunk)
        let frame: unknown
        while ((frame = decoder.shift()) !== null) {
          const request = frame as { kind: string; id?: string; method?: string }
          if (request.kind === 'hello') socket.write(encodeFrame({ kind: 'hello_ok', protocolVersion: MMS_PROTOCOL_VERSION, serverVersion: '0.1.1', instanceId: 'legacy-daemon', capabilities: [], globalSequence: 0 }))
          else if (request.kind === 'req') {
            requests.push(request.method!)
            socket.write(encodeFrame(mode === 'failed'
              ? { kind: 'res', id: request.id, ok: false, error: { code: 'method_not_allowed', message: 'Old service' } }
              : { kind: 'res', id: request.id, ok: true, result: { protocolVersion: MMS_PROTOCOL_VERSION, methods: mode === 'malformed' ? 'invalid' : ['health', 'capabilities'], capabilities: [] } }))
          }
        }
      })
    })
    await new Promise<void>((resolve, reject) => { legacy.once('error', reject); legacy.listen(endpoint, resolve) })
    const gui = new GuiMmsController({ homeDir: home, disableAutoStart: true, endpointOverride: endpoint, ownerTokenOverride: ownerToken })
    try {
      await expect(gui.start()).rejects.toThrow(/service stop.*not been stopped automatically/)
      expect(gui.connected).toBe(false)
      expect(requests).toEqual(['capabilities'])
      expect(mms.getOwnerLease()?.owner.token).toBe(ownerToken)
      expect(legacy.listening).toBe(true)
    } finally {
      await gui.stop()
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve, reject) => legacy.close(error => error ? reject(error) : resolve()))
    }
  })

  function advertiseOldMethods(missing = 'queue.list'): void {
    const transport = server as unknown as { sendRaw(session: unknown, value: unknown): boolean }
    const send = transport.sendRaw.bind(server)
    vi.spyOn(transport, 'sendRaw').mockImplementation((session, value) => {
      const frame = value as { result?: { methods?: string[] } }
      if (Array.isArray(frame.result?.methods)) {
        value = { ...frame, result: { ...frame.result, methods: frame.result.methods.filter(method => method !== missing) } }
      }
      return send(session, value)
    })
  }

  it('rejects a pre-E5 daemon that cannot report a recording or guard turning off the pill', async () => {
    advertiseOldMethods('meetings.active')
    const gui = new GuiMmsController({ homeDir: home, disableAutoStart: true, endpointOverride: endpoint, ownerTokenOverride: ownerToken })
    try {
      await expect(gui.start()).rejects.toThrow(/service stop.*Missing APIs: meetings\.active/)
      expect(gui.connected).toBe(false)
      expect(mms.getOwnerLease()?.owner.token).toBe(ownerToken)
    } finally { await gui.stop() }
  })

  it('rechecks the exact window connection and closes an incompatible window client', async () => {
    const gui = new GuiMmsController({ homeDir: home, disableAutoStart: true, endpointOverride: endpoint, ownerTokenOverride: ownerToken })
    await gui.start()
    advertiseOldMethods()
    const sender = Object.assign(new EventEmitter(), { id: 123, isDestroyed: () => false }) as unknown as WebContents
    const clients = (server as unknown as { clients: Set<unknown> }).clients
    const count = clients.size
    try {
      await expect(gui.prepareWindow(sender)).rejects.toThrow(/Missing APIs: queue.list/)
      expect(gui.getWindowBindingForSender(sender.id)).toBeNull()
      await vi.waitFor(() => expect(clients.size).toBe(count))
      expect(sender.listenerCount('destroyed')).toBe(0)
    } finally { await gui.stop() }
  })

  it('rejects an incompatible daemon on reconnect before ready or resnapshot', async () => {
    const gui = new GuiMmsController({ homeDir: home, disableAutoStart: true, endpointOverride: endpoint, ownerTokenOverride: ownerToken, reconnectBaseMs: 10 })
    await gui.start()
    const resnapshot = vi.fn(); gui.on('resnapshot', resnapshot)
    const errors = vi.fn(); gui.on('error', errors)
    await server.stop()
    server = new MmsProtocolServer({ mms, ownerToken, version: '0.1.1' })
    endpoint = await server.start()
    advertiseOldMethods()
    try {
      await vi.waitFor(() => expect(gui.connectionState).toBe('failed'), { timeout: 5_000 })
      expect(gui.connected).toBe(false)
      expect(resnapshot).not.toHaveBeenCalled()
      expect(errors).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('queue.list') }))
      expect(mms.getOwnerLease()?.owner.token).toBe(ownerToken)
    } finally { await gui.stop() }
  })

  it('mismatched/stale owner token fails without stealing ownership', async () => {
    const gui = new GuiMmsController({
      homeDir: home,
      disableAutoStart: true,
      endpointOverride: endpoint,
      ownerTokenOverride: 'wrong-token'
    })
    await expect(gui.start()).rejects.toThrow(/Hello rejected|auth|token/i)
    // Live owner lease intact
    expect(mms.getOwnerLease()?.owner.token).toBe(ownerToken)
    await gui.stop()
  })

  it('Electron client shutdown does not stop MMS', async () => {
    const gui = new GuiMmsController({
      homeDir: home,
      disableAutoStart: true,
      endpointOverride: endpoint,
      ownerTokenOverride: ownerToken
    })
    await gui.start()
    await gui.stop()
    // New client still connects to same server
    const gui2 = new GuiMmsController({
      homeDir: home,
      disableAutoStart: true,
      endpointOverride: endpoint,
      ownerTokenOverride: ownerToken
    })
    await gui2.start()
    await expect(gui2.request('health')).resolves.toMatchObject({ ok: true })
    await gui2.stop()
  })

  it('waits for a managed daemon reconnect instead of failing requests in the restart gap', async () => {
    const gui = new GuiMmsController({
      homeDir: home,
      managedDaemon: true,
      endpointOverride: endpoint,
      ownerTokenOverride: ownerToken,
      reconnectBaseMs: 10,
      requestTimeoutMs: 2_000
    })
    await gui.start()
    await server.stop()
    await vi.waitFor(() => expect(gui.connected).toBe(false))

    const pendingHealth = gui.request<{ ok: boolean }>('health')
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    endpoint = await server.start()
    mms.getOwnerLease()?.setEndpoint(endpoint)

    await expect(pendingHealth).resolves.toMatchObject({ ok: true })
    await gui.stop()
  })

  /** Drops the GUI's base connection and holds its reconnect until `release` is called. */
  async function holdReconnect(gui: GuiMmsController): Promise<{ connect: ReturnType<typeof vi.fn>; release: () => void }> {
    const internals = gui as unknown as { client: { close(): Promise<void> }; connectOnce: () => Promise<unknown> }
    const original = internals.connectOnce.bind(gui)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const connect = vi.spyOn(internals, 'connectOnce').mockImplementation(async () => {
      await gate
      return original()
    })
    await internals.client.close()
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1), { timeout: 5_000 })
    return { connect: connect as unknown as ReturnType<typeof vi.fn>, release }
  }

  it('a request during a reconnect joins it and leaves one service connection', async () => {
    const gui = new GuiMmsController({ homeDir: home, managedDaemon: true, endpointOverride: endpoint, ownerTokenOverride: ownerToken, reconnectBaseMs: 10, requestTimeoutMs: 5_000 })
    const clients = (server as unknown as { clients: Map<string, unknown> }).clients
    await gui.start()
    const baseline = clients.size
    try {
      const { connect, release } = await holdReconnect(gui)
      const health = gui.request<{ ok: boolean }>('health')
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(connect).toHaveBeenCalledTimes(1)
      release()
      await expect(health).resolves.toMatchObject({ ok: true })
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(connect).toHaveBeenCalledTimes(1)
      await vi.waitFor(() => expect(clients.size).toBe(baseline))
    } finally { await gui.stop() }
  })

  it('stop during a reconnect waits for it and never reports ready afterwards', async () => {
    const gui = new GuiMmsController({ homeDir: home, managedDaemon: true, endpointOverride: endpoint, ownerTokenOverride: ownerToken, reconnectBaseMs: 10, requestTimeoutMs: 5_000 })
    const clients = (server as unknown as { clients: Map<string, unknown> }).clients
    await gui.start()
    const baseline = clients.size
    try {
      const { release } = await holdReconnect(gui)
      const states: string[] = []
      gui.on('state', (state: string) => states.push(state))
      const stopping = gui.stop()
      // The held reconnect finishes only after stop has had time to finish on its own.
      await new Promise((resolve) => setTimeout(resolve, 50))
      release()
      await stopping
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(states.slice(states.indexOf('stopped') + 1)).toEqual([])
      expect(states).toContain('stopped')
      expect(gui.connected).toBe(false)
      await vi.waitFor(() => expect(clients.size).toBe(baseline - 1))
    } finally { await gui.stop() }
  })

  it('same-client send/steer/abort via controller', async () => {
    let release: (() => void) | null = null
    let entered!: () => void
    const waitEnter = new Promise<void>((r) => {
      entered = r
    })
    mms.settings.set({ provider: { llmProvider: 'openai', model: 'test' } })
    scriptTurns(mms, async () => {
      entered()
      await new Promise<void>((r) => {
        release = r
      })
      return 'done'
    })

    const gui = new GuiMmsController({
      homeDir: home,
      disableAutoStart: true,
      endpointOverride: endpoint,
      ownerTokenOverride: ownerToken
    })
    await gui.start()
    const thread = mms.threads.createThread('GuiFlow')

    const sendP = gui.request('orchestrator.send', {
      threadId: thread.id,
      content: 'from gui client'
    })
    await waitEnter
    const steer = await gui.request<{ ok: boolean }>('orchestrator.steer', {
      threadId: thread.id,
      text: 'prefer tests'
    })
    expect(steer.ok).toBe(true)
    const abort = await gui.request<{ ok: boolean }>('orchestrator.abort', {
      threadId: thread.id
    })
    expect(abort.ok).toBe(true)
    release?.()
    await sendP
    await gui.stop()
  })

  it('disconnect during turn; subsequent snapshot contains result', async () => {
    let release: (() => void) | null = null
    let entered!: () => void
    const waitEnter = new Promise<void>((r) => {
      entered = r
    })
    mms.settings.set({ provider: { llmProvider: 'openai', model: 'test' } })
    scriptTurns(mms, async () => {
      entered()
      await new Promise<void>((r) => {
        release = r
      })
      return 'persisted-after-disconnect'
    })

    const gui = new GuiMmsController({
      homeDir: home,
      disableAutoStart: true,
      endpointOverride: endpoint,
      ownerTokenOverride: ownerToken
    })
    await gui.start()
    const thread = mms.threads.createThread('Persist')
    const sendP = gui.request('orchestrator.send', {
      threadId: thread.id,
      content: 'survive client death'
    })
    await waitEnter
    // Simulate Electron process death: stop client only
    await gui.stop()
    await sendP.catch(() => undefined)
    release?.()
    await vi.waitFor(() => {
      const messages = mms.orchestrator.getMessages(thread.id)
      expect(
        messages.some((m) => m.content === 'survive client death') ||
          messages.some((m) => m.content.includes('persisted') || m.content.includes('Stopped'))
      ).toBe(true)
    })

    // Subsequent client sees authoritative snapshot
    const gui2 = new GuiMmsController({
      homeDir: home,
      disableAutoStart: true,
      endpointOverride: endpoint,
      ownerTokenOverride: ownerToken
    })
    await gui2.start()
    await vi.waitFor(async () => {
      const snap = await gui2.snapshotThread(thread.id)
      expect(snap.messages.length).toBeGreaterThan(0)
    })
    await gui2.stop()
  })

  it('bootstrap presentation selects/creates thread and snapshots', async () => {
    const gui = new GuiMmsController({
      homeDir: home,
      disableAutoStart: true,
      endpointOverride: endpoint,
      ownerTokenOverride: ownerToken
    })
    await gui.start()
    const presentation = new PresentationState()
    const broadcasts: Array<{ channel: string; data: unknown }> = []
    const turnSnaps: unknown[] = []
    await bootstrapPresentation(
      gui,
      presentation,
      (channel, data) => {
        broadcasts.push({ channel, data })
      },
      { onTurnSnapshot: (snap) => turnSnaps.push(snap) }
    )
    expect(presentation.getActiveThreadId()).toBeTruthy()
    expect(broadcasts.some((b) => b.channel === 'thread:view')).toBe(true)
    expect(broadcasts.some((b) => b.channel === 'threads:updated')).toBe(true)
    // Daemon turn state must be forwarded so a reopened GUI never shows a
    // live turn as idle (queued prompts looking stuck).
    expect(turnSnaps).toHaveLength(1)
    await gui.stop()
  })
})

describe('protocolEventBridge IPC mapping', () => {
  it('maps protocol events to preload-compatible channels', () => {
    const presentation = new PresentationState()
    presentation.setActiveThreadId('t1')
    const seen: Array<{ channel: string; data: unknown }> = []
    const broadcast = (channel: string, data: unknown): void => {
      seen.push({ channel, data })
    }

    const msgEvent: ProtocolEvent = {
      kind: 'event',
      sequence: 1,
      type: 'thread.message',
      threadId: 't1',
      data: { message: { id: 'm1', content: 'hi' } },
      ts: new Date().toISOString()
    }
    expect(bridgeProtocolEvent(msgEvent, broadcast, presentation)).toBe(true)
    expect(seen.some((s) => s.channel === 'orchestrator:thread-message')).toBe(true)

    seen.length = 0
    const bgEvent: ProtocolEvent = {
      ...msgEvent,
      sequence: 2,
      threadId: 'other'
    }
    bridgeProtocolEvent(bgEvent, broadcast, presentation)
    expect(seen.some((s) => s.channel === 'orchestrator:thread-message')).toBe(true)
    // The unscoped selected-thread alias was removed; only thread-scoped channels remain.
    expect(seen.some((s) => s.channel === 'orchestrator:message')).toBe(false)

    seen.length = 0
    broadcastThreadSnapshot(
      't1',
      {
        messages: [{ id: 'm' }],
        queue: [],
        connectionFailed: true,
        agents: [],
        tasks: []
      },
      broadcast,
      presentation
    )
    expect(seen.some((s) => s.channel === 'thread:view')).toBe(true)
    expect(seen.some((s) => s.channel === 'queue:updated')).toBe(true)
    expect(seen.some((s) => s.channel === 'orchestrator:connection-failed')).toBe(true)
  })

  it('forwards questions.cleared to the selected thread so stale prompts drop', () => {
    const presentation = new PresentationState()
    presentation.setActiveThreadId('t1')
    const seen: Array<{ channel: string; data: unknown }> = []
    const broadcast = (channel: string, data: unknown): void => {
      seen.push({ channel, data })
    }

    const cleared: ProtocolEvent = {
      kind: 'event',
      sequence: 1,
      type: 'questions.cleared',
      threadId: 't1',
      data: { requestId: 'r1', threadId: 't1' },
      ts: new Date().toISOString()
    }
    expect(bridgeProtocolEvent(cleared, broadcast, presentation)).toBe(true)
    expect(
      seen.some(
        (s) =>
          s.channel === 'orchestrator:questionsCleared' &&
          (s.data as { requestId?: string }).requestId === 'r1'
      )
    ).toBe(true)

    // Background threads must not clear the selected thread's composer.
    seen.length = 0
    bridgeProtocolEvent({ ...cleared, sequence: 2, threadId: 'other' }, broadcast, presentation)
    expect(seen.some((s) => s.channel === 'orchestrator:questionsCleared')).toBe(false)
  })
})
