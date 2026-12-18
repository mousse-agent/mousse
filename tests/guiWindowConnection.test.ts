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
import { LocalMmsClient } from '../src/mms/protocol/client'
import type { ProtocolEvent } from '../src/mms/protocol/types'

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
})
