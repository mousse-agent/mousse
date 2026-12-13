/**
 * A window's own connection to the service (#1042): it carries every update of the window's threads, so main notices
 * when it drops and opens it again without waiting for the window's next request, on the profile the window shows; acts
 * on a gap found while subscribing; numbers its events the way the service sends them; says where an answer stands
 * among those events; and follows the main connection when that gives up.
 */
import { mkdtempSync, rmSync } from 'fs'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { GuiMmsController } from '../src/main/mms/GuiMmsController'
import { AttachedBrowserHost } from '../src/main/browser/AttachedBrowserHost'
import { LocalMmsClient, MmsProtocolError } from '../src/mms/protocol/client'
import type { ProtocolEvent } from '../src/mms/protocol/types'
import { newId } from '../src/shared/net'
import { qualifyId } from '../src/shared/threadRef'
import { notAvailableRemotely } from '../src/mms/bridge/routed/computerErrors'
import { DomainRpcError } from '../src/mms/protocol/domainRegistry'

type Internals = {
  windowSessions: Map<number, { client: LocalMmsClient }>
}
type Ring = { push: (type: string, data: unknown, threadId?: string, profileId?: string) => ProtocolEvent; currentSequence: number }

describe("a window's own service connection", () => {
  let home: string
  let mms: MousseMainService
  let server: MmsProtocolServer
  let ownerToken: string
  let endpoint: string
  let gui: GuiMmsController
  const log: Array<{ event: string; fields: Record<string, unknown> }> = []

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-gui-link-'))
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'daemon' })
    await mms.start()
    ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    endpoint = await server.start()
    mms.getOwnerLease()?.setEndpoint(endpoint)
    gui = new GuiMmsController({ homeDir: home, disableAutoStart: true, endpointOverride: endpoint, ownerTokenOverride: ownerToken })
    log.length = 0
    gui.setConnectionLog({ write: (event, fields = {}) => void log.push({ event, fields }) })
    await gui.start()
  })

  afterEach(async () => {
    await gui.stop()
    await server.stop()
    await mms.stop()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  const windowSender = (id: number) => Object.assign(new EventEmitter(), { id, isDestroyed: () => false }) as unknown as WebContents
  const ringOf = (profileId: string): Ring => (server as unknown as { ringFor: (id: string) => Ring }).ringFor(profileId)

  it('asks the running service to refresh stale models when the desktop reopens', async () => {
    // Restart only the GUI connection. The service, and its provider state, survive.
    const profile = await mms.getProfileServices(mms.profileId)
    const refresh = vi.spyOn(profile.harness!.instances, 'refreshStaleModelsOnDesktopOpen')
    // A normal provider snapshot read is not a desktop startup request.
    await gui.request('providers.snapshots', { scope: { kind: 'device' } })
    expect(refresh).not.toHaveBeenCalled()

    await gui.stop()
    gui = new GuiMmsController({ homeDir: home, disableAutoStart: true, endpointOverride: endpoint, ownerTokenOverride: ownerToken })
    await gui.start()
    await gui.prepareWindow(windowSender(910))

    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce())
  })

  it('is opened again by itself when the service drops it, and the window is told to catch up', async () => {
    const sender = windowSender(901)
    await gui.prepareWindow(sender)
    const internals = gui as unknown as Internals
    const first = internals.windowSessions.get(901)!.client
    const reopened = vi.fn()
    gui.on('window-session-reopened', reopened)

    // The service closes the connection (a restart, or a window too slow to read): no request follows.
    ;(first as unknown as { socket: { destroy: () => void } }).socket.destroy()
    await vi.waitFor(() => expect(reopened).toHaveBeenCalledWith({ senderId: 901 }), { timeout: 5_000 })

    const second = internals.windowSessions.get(901)!.client
    expect(second).not.toBe(first)
    expect(second.connected).toBe(true)
    expect(gui.getWindowBindingForSender(901)).not.toBeNull()
    expect(log.map((line) => line.event)).toEqual(expect.arrayContaining(['window.subscribed', 'window.lost', 'window.reopened']))
    expect(log.find((line) => line.event === 'window.lost')?.fields).toMatchObject({ window: 901 })
    expect(log.filter((line) => line.event === 'window.subscribed').map((line) => line.fields.how)).toEqual(['opened', 'reopened'])

    // Live updates reach the new connection.
    const events: string[] = []
    gui.on('window-event', ({ senderId, event }: { senderId: number; event: ProtocolEvent }) => { if (senderId === 901) events.push(event.type) })
    await gui.runWithSender(sender, () => gui.request('threads.create', { name: 'After' }))
    await vi.waitFor(() => expect(events).toContain('threads.row'))
  })

  it("holds both panes' threads again on a new connection, including a thread of another computer", async () => {
    // The service lets go of what a lost connection held. Unheld, another computer's thread stops streaming
    // here after a while, and the window keeps its old transcript.
    const shown = ['main-thread', qualifyId(newId('node'), 'thread-on-pc')]
    gui.setShownThreadSource((senderId) => (senderId === 903 ? shown : []))
    const sent: Array<{ client: LocalMmsClient; method: string; params: unknown }> = []
    const request = LocalMmsClient.prototype.request
    vi.spyOn(LocalMmsClient.prototype, 'request').mockImplementation(function (this: LocalMmsClient, method: string, params?: unknown) {
      sent.push({ client: this, method, params })
      return request.call(this, method, params as never)
    } as typeof request)
    await gui.prepareWindow(windowSender(903))
    const internals = gui as unknown as Internals
    const first = internals.windowSessions.get(903)!.client
    const reopened = vi.fn()
    gui.on('window-session-reopened', reopened)

    ;(first as unknown as { socket: { destroy: () => void } }).socket.destroy()
    await vi.waitFor(() => expect(reopened).toHaveBeenCalledWith({ senderId: 903 }), { timeout: 5_000 })
    const second = internals.windowSessions.get(903)!.client
    const focused = (client: LocalMmsClient) => sent.filter((call) => call.client === client && call.method === 'threads.focus').map((call) => call.params)
    const expected = shown.map((threadId) => ({ threadId, focused: true }))
    expect(focused(first)).toEqual(expected)
    expect(focused(second)).toEqual(expected)
    vi.restoreAllMocks()
    gui.setShownThreadSource(null)
  })

  // A closed tab's proof the service refused closed each new connection right after it subscribed, so the window's
  // next request opened another: thousands of connections, and catch-ups failing with `window_not_connected` (#3079).
  it("stays open when the in-app browser's proof for a tab closed earlier is refused", async () => {
    const refusal = new MmsProtocolError('policy_denied', 'Invalid attached browser closure proof')
    const acknowledgeClosed = vi.fn(async () => { throw refusal })
    gui.setAttachedBrowserHost({ handleCommand: vi.fn(), releaseWindow: async () => undefined, acknowledgeClosed, shutdown: async () => undefined })
    const sender = windowSender(905)
    await gui.prepareWindow(sender)
    const internals = gui as unknown as Internals
    const client = internals.windowSessions.get(905)!.client
    expect(client.connected).toBe(true)

    // The window's own requests go through the same connection: none opens another.
    await gui.runWithSender(sender, () => gui.request('threads.list'))
    await gui.runWithSender(sender, () => gui.request('threads.list'))
    expect(internals.windowSessions.get(905)!.client).toBe(client)
    expect(log.filter((line) => line.event === 'window.subscribed')).toHaveLength(1)
    expect(acknowledgeClosed).toHaveBeenCalledTimes(1)
    expect(log.find((line) => line.event === 'window.browser-ack-failed')?.fields).toMatchObject({ window: 905, error: 'MmsProtocolError:policy_denied' })
  })

  it('is opened again when it drops while the proof for a closed tab is being acknowledged', async () => {
    const internals = gui as unknown as Internals
    let drops = 1
    const acknowledgeClosed = vi.fn(async () => {
      if (drops <= 0) return
      drops -= 1
      const client = internals.windowSessions.get(906)!.client
      ;(client as unknown as { socket: { destroy: () => void } }).socket.destroy()
      await vi.waitFor(() => expect(client.connected).toBe(false))
      throw Object.assign(new Error('socket closed'), { code: 'ECONNRESET' })
    })
    gui.setAttachedBrowserHost({ handleCommand: vi.fn(), releaseWindow: async () => undefined, acknowledgeClosed, shutdown: async () => undefined })
    await gui.prepareWindow(windowSender(906)).catch(() => undefined)
    await vi.waitFor(() => expect(internals.windowSessions.get(906)?.client.connected).toBe(true), { timeout: 5_000 })
    expect(acknowledgeClosed).toHaveBeenCalledTimes(2)
  })

  it("is not opened again after main closed it itself", async () => {
    const sender = windowSender(902)
    await gui.prepareWindow(sender)
    const reopened = vi.fn()
    gui.on('window-session-reopened', reopened)
    await gui.stop()
    await new Promise((resolve) => setTimeout(resolve, 1_200))
    expect(reopened).not.toHaveBeenCalled()
    expect(log.some((line) => line.event === 'window.lost')).toBe(false)
    await gui.start()
  })

  it('asks for a catch-up at once when its subscription reports a gap, without waiting for another event', async () => {
    for (let i = 0; i < 600; i += 1) ringOf(mms.profileId).push('test.filler', { i })
    const resnapshots = vi.fn()
    gui.on('window-resnapshot', resnapshots)
    await gui.prepareWindow(windowSender(903))
    expect(resnapshots).toHaveBeenCalledWith({ senderId: 903, subscribed: true })
    expect(log.find((line) => line.event === 'window.subscribed')?.fields).toMatchObject({ window: 903, gap: true })
  })

  it("hears its first live updates when the service's installation-wide counter is ahead of its profile's", async () => {
    // Events of another profile advance the installation-wide counter, not this profile's.
    const installation = (server as unknown as { ring: Ring }).ring
    for (let i = 0; i < 50; i += 1) installation.push('other.profile', { i })
    const sender = windowSender(904)
    await gui.prepareWindow(sender)
    const events: string[] = []
    gui.on('window-event', ({ senderId, event }: { senderId: number; event: ProtocolEvent }) => { if (senderId === 904) events.push(event.type) })
    await gui.runWithSender(sender, () => gui.request('threads.create', { name: 'First live update' }))
    await vi.waitFor(() => expect(events).toContain('threads.row'))
    await vi.waitFor(() => expect((gui as unknown as Internals).windowSessions.get(904)!.client.lastKnownSequence).toBe(ringOf(mms.profileId).currentSequence))
  })

  it('a replay that skips numbers the ring replaced with newer copies is not a gap', async () => {
    const ring = ringOf(mms.profileId)
    for (let i = 0; i < 5; i += 1) {
      ring.push('thread.message-updated', { message: { id: 'm1', content: `v${i}` } }, 't-replaced')
      ring.push('test.between', { i })
    }
    await gui.prepareWindow(windowSender(905))
    expect((gui as unknown as Internals).windowSessions.get(905)!.client.requiresResnapshot).toBe(false)
  })

  it('says where a status answer stands among the window\'s updates: the service, and its event number at the read', async () => {
    const sender = windowSender(906)
    await gui.prepareWindow(sender)
    const { thread } = await gui.runWithSender(sender, () => gui.request<{ thread: { id: string } }>('threads.create', { name: 'Status' }))
    const client = (gui as unknown as Internals).windowSessions.get(906)!.client
    const status = await gui.turnStatusForSender(906, thread.id)
    expect(status.activeTurn).toEqual({ active: false, running: false })
    expect(status.instance).toBe(client.hello?.instanceId)
    expect(status.revision).toBe(ringOf(mms.profileId).currentSequence)
    const statuses = await gui.activityForSender(906)
    expect(statuses).toMatchObject({ instance: client.hello?.instanceId, revision: ringOf(mms.profileId).currentSequence })
  })

  it('a connection opened again is bound to the profile the window shows, not the default', async () => {
    const host = mms.getInstallationHost()!
    const alice = host.manager.create({ displayName: 'Alice', slug: 'alice' })
    await (await mms.getProfileServices(alice.id)).start()
    const sender = windowSender(908)
    await gui.prepareWindow(sender)
    await gui.runWithSender(sender, () => gui.request('profiles.bind', { profile: alice.id }))
    expect(gui.getWindowBindingForSender(908)?.profileId).toBe(alice.id)
    const reopened = vi.fn()
    gui.on('window-session-reopened', reopened)

    ;((gui as unknown as Internals).windowSessions.get(908)!.client as unknown as { socket: { destroy: () => void } }).socket.destroy()
    await vi.waitFor(() => expect(reopened).toHaveBeenCalledWith({ senderId: 908 }), { timeout: 5_000 })
    expect(gui.getWindowBindingForSender(908)?.profileId).toBe(alice.id)

    // What the window hears from then on is Alice's.
    const events: ProtocolEvent[] = []
    gui.on('window-event', ({ senderId, event }: { senderId: number; event: ProtocolEvent }) => { if (senderId === 908) events.push(event) })
    await gui.runWithSender(sender, () => gui.request('threads.create', { name: 'Alice thread' }))
    await vi.waitFor(() => expect(events.some((event) => event.type === 'threads.row')).toBe(true))
    expect(events.filter((event) => event.profileId).every((event) => event.profileId === alice.id)).toBe(true)
  })

  it('a profile switch with the in-app browser host in place succeeds, and the host acknowledges on the new profile', async () => {
    const host = mms.getInstallationHost()!
    const alice = host.manager.create({ displayName: 'Alice', slug: 'alice' })
    await (await mms.getProfileServices(alice.id)).start()
    // Wired as the app wires it: the host reads the window's binding from the controller.
    const browser = new AttachedBrowserHost({
      binding: (senderId) => gui.getWindowBindingForSender(senderId),
      request: (target, method, params) => gui.requestAttachedBrowser(target, method, params)
    })
    gui.setAttachedBrowserHost(browser)
    const acknowledged: Array<string | undefined> = []
    const acknowledge = browser.acknowledgeClosed.bind(browser)
    vi.spyOn(browser, 'acknowledgeClosed').mockImplementation(async (target) => {
      acknowledged.push(gui.getWindowBindingForSender(target.id)?.profileId)
      return acknowledge(target)
    })
    const sender = windowSender(910)
    await gui.prepareWindow(sender)

    const bound = await gui.runWithSender(sender, () => gui.request<{ profile: { id: string } }>('profiles.bind', { profile: alice.id }))
    expect(bound.profile.id).toBe(alice.id)
    expect(gui.getWindowBindingForSender(910)?.profileId).toBe(alice.id)
    expect(acknowledged.at(-1)).toBe(alice.id)
  })

  it('a switch whose answer is lost after the service bound the window follows the service, also when the connection is opened again', async () => {
    const host = mms.getInstallationHost()!
    const alice = host.manager.create({ displayName: 'Alice', slug: 'alice' })
    await (await mms.getProfileServices(alice.id)).start()
    const sender = windowSender(911)
    await gui.prepareWindow(sender)
    const client = (gui as unknown as Internals).windowSessions.get(911)!.client
    const original = client.request.bind(client)
    // The service binds the window; the answer never arrives in time.
    const lost = vi.spyOn(client, 'request').mockImplementation(async (method, params, ...rest) => {
      const answer = await original(method, params, ...rest)
      if (method === 'profiles.bind') throw new Error('Request timeout: profiles.bind')
      return answer
    })

    await expect(gui.runWithSender(sender, () => gui.request('profiles.bind', { profile: alice.id }))).rejects.toThrow('Request timeout')
    lost.mockRestore()
    expect(gui.getWindowBindingForSender(911)?.profileId).toBe(alice.id)

    const reopened = vi.fn()
    gui.on('window-session-reopened', reopened)
    ;(client as unknown as { socket: { destroy: () => void } }).socket.destroy()
    await vi.waitFor(() => expect(reopened).toHaveBeenCalledWith({ senderId: 911 }), { timeout: 5_000 })
    expect(gui.getWindowBindingForSender(911)?.profileId).toBe(alice.id)
  })

  it('stops opening a window again once the main connection gives up, and both come back when the person asks', async () => {
    gui.on('error', () => undefined)
    const limited = new GuiMmsController({ homeDir: home, managedDaemon: true, endpointOverride: endpoint, ownerTokenOverride: ownerToken, maxReconnectAttempts: 3, reconnectBaseMs: 20 })
    const lines: Array<{ event: string; fields: Record<string, unknown> }> = []
    limited.setConnectionLog({ write: (event, fields = {}) => void lines.push({ event, fields }) })
    limited.on('error', () => undefined)
    try {
      await limited.start()
      const sender = windowSender(909)
      await limited.prepareWindow(sender)
      const restored = vi.fn()
      limited.on('resnapshot', restored)
      const reopened = vi.fn()
      limited.on('window-session-reopened', reopened)

      // The service goes away and cannot be reached again.
      await server.stop()
      await vi.waitFor(() => expect(limited.connectionState).toBe('failed'), { timeout: 10_000 })
      const atGiveUp = lines.length
      expect(lines.some((line) => line.event === 'window.waiting')).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 2_500))
      // Nothing tries again by itself: no window reopen, no reconnect, and the log stays as it was.
      expect(lines.slice(atGiveUp)).toEqual([])
      expect(lines.filter((line) => line.event === 'window.reopen-failed')).toEqual([])
      expect(atGiveUp).toBeLessThan(20)

      // The window's own requests (a list it reads every half minute) do not try again: they fail at once.
      await expect(limited.runWithSender(sender, () => limited.request('threads.list'))).rejects.toThrow('MMS reconnect is unavailable')
      expect(lines.slice(atGiveUp)).toEqual([])

      // The service is back and the person does something in the window: one try, and the window is opened again.
      server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
      await server.start()
      limited.notePersonInput(909)
      await limited.runWithSender(sender, () => limited.request('threads.list'))
      expect(lines.some((line) => line.event === 'service.retry' && line.fields.by === 'person')).toBe(true)
      expect(restored).toHaveBeenCalledWith(expect.objectContaining({ reason: 'reconnect:retry' }))
      await vi.waitFor(() => expect(reopened).toHaveBeenCalledWith({ senderId: 909 }))
      expect(limited.getWindowBindingForSender(909)).not.toBeNull()
    } finally {
      await limited.stop()
    }
  }, 30_000)

  it("tells the window that asked when the service says an action happens only on another computer", async () => {
    const studio = newId('node')
    // The router's refusal of a method without a routed row, called with a thread of `studio` (ThreadRouter.dispatch). It
    // stands in for the router here, which this service runs with routing off.
    const original = mms.domains.dispatch.bind(mms.domains)
    vi.spyOn(mms.domains, 'dispatch').mockImplementation((context, method, params) => {
      if (method === 'integrations.snapshot') throw notAvailableRemotely({ node: studio, name: 'Studio PC' }, method)
      return original(context, method, params)
    })
    const told: unknown[] = []
    gui.on('window-local-only-refusal', (event) => told.push(event))
    const sender = windowSender(912)
    await gui.prepareWindow(sender)

    // The caller still gets the failure; the window that asked is told which computer the action needs.
    await expect(gui.runWithSender(sender, () => gui.request('integrations.snapshot', {}))).rejects.toMatchObject({ code: 'not_available_remotely' })
    // With the profile the window asked under, so a window that switched profile since is not told (registerGuiIpc).
    expect(gui.getWindowBindingForSender(912)).toMatchObject({ profileId: expect.any(String) })
    expect(told).toEqual([{ senderId: 912, binding: gui.getWindowBindingForSender(912), refusal: { node: studio, name: 'Studio PC', method: 'integrations.snapshot', message: 'This happens on Studio PC, not from here.' } }])

    // Any other failure, and a request no window made, tell no window.
    vi.mocked(mms.domains.dispatch).mockImplementation(() => { throw new DomainRpcError('invalid_params', 'No.') })
    await expect(gui.runWithSender(sender, () => gui.request('integrations.snapshot', {}))).rejects.toMatchObject({ code: 'invalid_params' })
    vi.mocked(mms.domains.dispatch).mockImplementation(() => { throw notAvailableRemotely({ node: studio, name: 'Studio PC' }, 'integrations.snapshot') })
    await expect(gui.request('integrations.snapshot', {})).rejects.toMatchObject({ code: 'not_available_remotely' })
    expect(told).toHaveLength(1)
  })
})

describe("the service's hello", () => {
  let home: string
  let mms: MousseMainService
  let server: MmsProtocolServer

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-hello-'))
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'daemon' })
    await mms.start()
    server = new MmsProtocolServer({ mms, ownerToken: mms.getOwnerLease()!.owner.token, version: 'test' })
    await server.start()
  })
  afterEach(async () => {
    await server.stop()
    await mms.stop()
    rmSync(home, { recursive: true, force: true })
  })

  it("reports the default profile's event number, the one an unbound client is sent", async () => {
    const installation = (server as unknown as { ring: Ring }).ring
    for (let i = 0; i < 20; i += 1) installation.push('other.profile', { i })
    const client = new LocalMmsClient({ homeDir: home, ownerToken: mms.getOwnerLease()!.owner.token, endpoint: server.endpoint!, clientType: 'cli' })
    try {
      const hello = await client.connect()
      expect(hello.globalSequence).toBe(server.globalSequence)
      expect(hello.globalSequence).toBeLessThan(installation.currentSequence)
    } finally {
      await client.close()
    }
  })
})
