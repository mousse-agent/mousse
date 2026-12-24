/**
 * What a window asks of a very large Group, over a real connection to the service, with main's IPC layer as it runs.
 * Only the chat Group client is a stand-in.
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>())
const windows = vi.hoisted(() => [] as unknown[])

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler) }, removeHandler: () => undefined, removeAllListeners: () => undefined, on: () => undefined },
  BrowserWindow: { getAllWindows: () => windows },
  Notification: Object.assign(class { on() { return this } show() { return undefined } }, { isSupported: () => false }),
  app: { getPath: () => '', getVersion: () => '0.0.0', on: () => undefined },
  shell: {},
  dialog: {},
  clipboard: {},
  nativeTheme: { on: () => undefined },
  screen: { on: () => undefined, getAllDisplays: () => [] },
  session: {},
  webContents: {}
}))

import { registerGuiIpc, type GuiIpcServices } from '../src/main/ipc/registerGuiIpc'
import { GuiMmsController } from '../src/main/mms/GuiMmsController'
import { PresentationState } from '../src/main/mms/PresentationState'
import { WindowRoles } from '../src/main/windows/windowRoles'
import { GroupService } from '../src/mms/groups/GroupService'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'

const webContents = Object.assign(new EventEmitter(), { id: 43, isDestroyed: () => false, send: () => undefined })
const win = Object.assign(new EventEmitter(), { isDestroyed: () => false, isFocused: () => false, isMinimized: () => false, webContents })
windows.push(win)
const inert = (base: object = {}): object => new Proxy(base, { get: (target, key) => key in target ? (target as Record<PropertyKey, unknown>)[key] : () => undefined })

let home: string
let mms: MousseMainService
let server: MmsProtocolServer
let gui: GuiMmsController

type Answer = { ok: boolean; value?: unknown; error?: { code: string } }
const ask = (method: string, params: unknown) => handlers.get('platform:request')!({ sender: webContents }, { method, params }) as Promise<Answer>
const id = (kind: string, n: number) => kind + n.toString(16).padStart(31, '0')
const groupId = 'a'.repeat(32)
const channelId = 'c'.repeat(32)

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'mousse-groups-large-'))
  process.env.MOUSSE_HOME = home
  mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'daemon' })
  await mms.start()
  const ownerToken = mms.getOwnerLease()!.owner.token
  server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
  const endpoint = await server.start()
  mms.getOwnerLease()?.setEndpoint(endpoint)
  gui = new GuiMmsController({ homeDir: home, managedDaemon: true, endpointOverride: endpoint, ownerTokenOverride: ownerToken, reconnectBaseMs: 50 })
  gui.on('error', () => undefined)
  await gui.start()
  registerGuiIpc({
    guiMms: gui, presentation: new PresentationState(), settings: inert({ get: () => ({ notifications: {} }) }), browserView: inert(), repoRoot: ''
  } as unknown as GuiIpcServices, new WindowRoles(win as never))
  await gui.prepareWindow(webContents as never)
}, 60_000)

afterEach(() => vi.restoreAllMocks())
afterAll(async () => {
  await gui.stop()
  await server.stop()
  await mms.stop()
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  delete process.env.MOUSSE_HOME
})

describe('who a channel is for, in a very large Group', () => {
  it('reaches the chat Group client whole, and no other request may be that long', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const call = vi.spyOn(GroupService.prototype, 'call').mockResolvedValue({ revision: '2' } as never)
    const memberIds = Array.from({ length: 60_000 }, (_, n) => id('a', n))
    const botIds = Array.from({ length: 5_000 }, (_, n) => id('b', n))
    const save = { groupId, channelId, opId: 'save', expectedRevision: '1', name: 'Everyone', memberIds, botIds }
    expect(await ask('groups.channels.update', save)).toEqual({ ok: true, value: { revision: '2' } })
    expect(call.mock.calls[0]!.slice(0, 2)).toEqual(['groups.channels.update', save])
    call.mockClear()
    // Asked past main's own check, the service still refuses.
    const long = gui.runWithSender(webContents as never, () => gui.request('groups.send', { groupId, channelId, clientId: 'one', text: 'x'.repeat(600_000) }))
    await expect(long).rejects.toMatchObject({ code: 'params_too_large' })
    expect(call).not.toHaveBeenCalled()
  })
})
