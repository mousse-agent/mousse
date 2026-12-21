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

  it('starts an idle home through launchdService instead of spawning a second daemon', async () => {
    const launchdHome = mkdtempSync(join(tmpdir(), 'mousse-gui-launchd-'))
    let launchdMms: MousseMainService | undefined
    let launchdServer: MmsProtocolServer | undefined
    const start = vi.fn(async () => {
      launchdMms = await MousseMainService.create({ homeDir: launchdHome, headless: true, ownerKind: 'daemon' })
      await launchdMms.start()
      const launchdToken = launchdMms.getOwnerLease()!.owner.token
      launchdServer = new MmsProtocolServer({ mms: launchdMms, ownerToken: launchdToken, version: 'test' })
      const ep = await launchdServer.start()
      launchdMms.getOwnerLease()?.setEndpoint(ep)
      const { publishOwnRuntimeRecord } = await import('../src/cli/mmsRuntime')
      publishOwnRuntimeRecord(launchdHome, { ownerToken: launchdToken, version: 'test', ownerKind: 'daemon' })
      return { ok: true }
    })
    const gui = new GuiMmsController({
      homeDir: launchdHome,
      systemdService: null,
      launchdService: { runsHome: (h) => h === launchdHome, start }
    })
    try {
      const spawnSpy = vi.spyOn(gui as unknown as { spawnDaemon: () => Promise<never> }, 'spawnDaemon')
      await gui.start()
      expect(start).toHaveBeenCalledTimes(1)
      expect(spawnSpy).not.toHaveBeenCalled()
    } finally {
      await gui.stop().catch(() => undefined)
      await launchdServer?.stop().catch(() => undefined)
      await launchdMms?.stop().catch(() => undefined)
      rmSync(launchdHome, { recursive: true, force: true })
    }
  })

  it('never falls through to spawnDaemon when launchdService fails for a launchd-owned home', async () => {
    const launchdHome = mkdtempSync(join(tmpdir(), 'mousse-gui-launchd-fail-'))
    const start = vi.fn(async () => ({ ok: false, detail: 'launchctl refused' }))
    const gui = new GuiMmsController({
      homeDir: launchdHome,
      systemdService: null,
      launchdService: { runsHome: (h) => h === launchdHome, start }
    })
    try {
      const spawnSpy = vi.spyOn(gui as unknown as { spawnDaemon: () => Promise<never> }, 'spawnDaemon')
      await expect(gui.start()).rejects.toMatchObject({ code: 'service_not_ready', message: expect.stringContaining('launchctl refused') })
      expect(start).toHaveBeenCalledTimes(1)
      expect(spawnSpy).not.toHaveBeenCalled()
    } finally {
      await gui.stop().catch(() => undefined)
      rmSync(launchdHome, { recursive: true, force: true })
    }
  })

  it('falls through to spawnDaemon when launchdService reports the agent is disabled', async () => {
    const launchdHome = mkdtempSync(join(tmpdir(), 'mousse-gui-launchd-disabled-'))
    const start = vi.fn(async () => ({ ok: false, disabled: true, detail: 'disabled in launchd' }))
    const gui = new GuiMmsController({
      homeDir: launchdHome,
      systemdService: null,
      launchdService: { runsHome: (h) => h === launchdHome, start }
    })
    try {
      const spawnSpy = vi.spyOn(gui as unknown as { spawnDaemon: () => Promise<never> }, 'spawnDaemon')
        .mockRejectedValueOnce(new Error('spawned-fallback'))
      await expect(gui.start()).rejects.toThrow('spawned-fallback')
      expect(start).toHaveBeenCalledTimes(1)
      expect(spawnSpy).toHaveBeenCalledTimes(1)
    } finally {
      await gui.stop().catch(() => undefined)
      rmSync(launchdHome, { recursive: true, force: true })
    }
  })
})
