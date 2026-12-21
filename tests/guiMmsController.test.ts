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
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { GuiMmsController } from '../src/main/mms/GuiMmsController'
import { MMS_PROTOCOL_VERSION } from '../src/mms/protocol/types'
import { scriptTurns } from './net/bridge/hub/fixture'

describe('GuiMmsController lifecycle', () => {
  let home: string
  let mms: MousseMainService
  let server: MmsProtocolServer
  let ownerToken: string
  let endpoint: string

  beforeEach(async () => {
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

  it('disconnect during turn; subsequent snapshot contains result', async () => {
    let release: (() => void) | null = null
    let entered!: () => void
    const waitEnter = new Promise<void>((r) => {
      entered = r
    })
    mms.settings.set({ provider: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'test' } })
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

  it('restartService stops the running service with a requested cause and starts a replacement with a new pid and token', async () => {
    const { spawn } = await import('node:child_process')
    const { randomBytes } = await import('node:crypto')
    const { writeFileSync } = await import('node:fs')
    const { daemonStopCauseOf } = await import('../src/cli/daemonDiagnostics')
    const { getMmsRuntimePath, readStopRequest } = await import('../src/cli/mmsRuntime')
    const { getMmsOwnerPath, resolveOwnerStatus } = await import('../src/mms/ownership/MmsOwnerLease')

    const restartHome = mkdtempSync(join(tmpdir(), 'mousse-gui-restart-'))
    const children: Array<ReturnType<typeof spawn>> = []
    const observedReasons: string[] = []
    let nextChildPid: number | undefined

    // Minimal stand-in daemon process holding a real owner + runtime file; exits cleanly on stop request.
    const startStandIn = async () => {
      const token = randomBytes(32).toString('hex')
      const instanceId = randomBytes(16).toString('hex')
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10_000)'], { stdio: 'ignore' })
      children.push(child)
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve)
        child.once('error', reject)
      })
      const ownerPath = getMmsOwnerPath(restartHome)
      const runtimePath = getMmsRuntimePath(restartHome)
      const now = new Date().toISOString()
      writeFileSync(ownerPath, JSON.stringify({
        pid: child.pid!,
        token,
        processInstanceId: instanceId,
        kind: 'daemon',
        protocolVersion: 1,
        home: restartHome,
        acquiredAt: now,
        heartbeatAt: now,
        endpoint: 'ipc://stand-in'
      }))
      writeFileSync(runtimePath, JSON.stringify({
        pid: child.pid!,
        processInstanceId: instanceId,
        token,
        home: restartHome,
        startedAt: now,
        readyAt: now,
        version: 'test',
        protocolVersion: 1,
        ownerKind: 'daemon'
      }))
      const watch = setInterval(() => {
        const req = readStopRequest(restartHome, token)
        if (!req) return
        clearInterval(watch)
        if (req.reason) observedReasons.push(req.reason)
        rmSync(runtimePath, { force: true })
        rmSync(ownerPath, { force: true })
        child.kill('SIGTERM')
      }, 20)
      watch.unref()
      child.once('exit', () => clearInterval(watch))
      return { pid: child.pid!, token }
    }

    const gui = new GuiMmsController({
      homeDir: restartHome,
      systemdService: {
        runsHome: (h) => h === restartHome,
        start: async () => {
          const second = await startStandIn()
          nextChildPid = second.pid
          return { ok: true }
        }
      }
    })
    try {
      const first = await startStandIn()
      const result = await gui.restartService('requested-local-network-restart')
      expect(observedReasons).toEqual(['requested-local-network-restart'])
      expect(daemonStopCauseOf(observedReasons[0]!)).toBe('requested')
      expect(result.previousPid).toBe(first.pid)
      expect(result.nextPid).toBe(nextChildPid)
      expect(result.nextPid).not.toBe(first.pid)
      const live = resolveOwnerStatus(restartHome)
      expect(live.owned).toBe(true)
      expect(live.record?.pid).toBe(nextChildPid)
      expect(live.record?.token).not.toBe(first.token)
    } finally {
      await gui.stop().catch(() => undefined)
      for (const child of children) if (child.exitCode === null) child.kill('SIGKILL')
      rmSync(restartHome, { recursive: true, force: true })
    }
  })
})
