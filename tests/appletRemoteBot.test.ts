/**
 * An applet of another computer's bot in a window: main reads it through that bot (`bots.remote.applet`) and runs it in
 * the same sandboxed page as any applet; what the page saves goes back to the bot's computer
 * (`bots.remote.appletState`), and nothing is saved while it shows from the copy kept here.
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppletMount } from '../src/main/applets/AppletRuntimeManager'
import { newId } from '../src/shared/net'

vi.mock('electron', () => {
  class View { setBounds() {} setVisible() {} addChildView() {} removeChildView() {} }
  return {
    session: { fromPartition: vi.fn() },
    View,
    WebContentsView: class extends View {},
    BrowserWindow: class {},
    dialog: { showSaveDialog: vi.fn() }
  }
})

const { registerAppletIpc } = await import('../src/main/applets/registerAppletIpc')
const { AppletRuntimeManager } = await import('../src/main/applets/AppletRuntimeManager')

type Handler = (event: unknown, input: unknown) => unknown
type Emit = (event: { runtimeId: string; threadId: string; revisionId: string; type: string; payload: unknown }) => void

const BOT = `${newId('node')}:bot-0123456789ab`
const PICTURE = 'https://pictures.example/house.png'
const source = { schemaVersion: 1, title: 'Budget', description: '', html: `<p>4000</p><img src="${PICTURE}">`, css: '', js: '', stateVersion: 1 }
const bundle = { appletId: 'a1', revisionId: 'r1', sourceHash: 'h1', title: 'Budget', description: '', source }

function setup(opened: { state: unknown; readOnly?: true }) {
  const handlers = new Map<string, Handler>()
  const threadState: { value: unknown } = { value: undefined }
  const contents = Object.assign(new EventEmitter(), { id: 7, mainFrame: {}, isDestroyed: () => false, send: vi.fn() })
  const window = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false })
  const request = vi.fn(async (method: string, _params?: unknown): Promise<unknown> => {
    if (method === 'bots.remote.applet') return { bundle, ...opened }
    if (method === 'applets.get') return bundle
    if (method === 'applets.state.get') return { state: threadState.value }
    if (method === 'bots.remote.webPicture') return { path: copy }
    if (method === 'applets.picture') return { mimeType: 'image/png', size: PNG.length, data: PNG.toString('base64') }
    return { saved: true }
  })
  const gui = Object.assign(new EventEmitter(), {
    getWindowBindingForSender: () => ({ profileId: 'profile-1', epoch: 1 }),
    request,
    runWithSender: (_sender: unknown, work: () => unknown) => work()
  })
  registerAppletIpc((channel, handler) => handlers.set(channel, handler), gui as never, () => [window as never])
  // The page main mounts, and what it hears from it.
  const mounted: Array<{ source: unknown; state: unknown }> = []
  const pictures: Array<NonNullable<AppletMount['pictures']>> = []
  let emit: Emit | undefined
  vi.spyOn(AppletRuntimeManager.prototype, 'mount').mockImplementation(function (this: unknown, input) {
    emit = (this as { emit: Emit }).emit
    mounted.push({ source: input.source, state: input.state })
    pictures.push(input.pictures!)
    return 'mousse-applet://page'
  })
  const event = { sender: contents, senderFrame: contents.mainFrame }
  const mount = () => handlers.get('applets:mount')!(event, { threadId: 'ignored', appletId: 'a1', revisionId: 'r1', sourceHash: 'h1', bot: { botId: BOT, messageId: 'm1' } }) as Promise<{ runtimeId: string; readOnly?: true }>
  const save = (runtimeId: string, state: unknown) => emit!({ runtimeId, threadId: `bot:${BOT}`, revisionId: 'r1', type: 'state', payload: state })
  const mountThread = () => handlers.get('applets:mount')!(event, { threadId: 't1', appletId: 'a1', revisionId: 'r1', sourceHash: 'h1' }) as Promise<unknown>
  const saved = async (state: unknown) => {
    threadState.value = state
    gui.emit('window-event', { senderId: 7, event: { type: 'applets.stateSaved', data: { threadId: 't1', appletId: 'a1', revisionId: 'r1' } } })
    await new Promise((resolve) => setImmediate(resolve))
    return released()
  }
  const serviceRestarts = () => {
    gui.emit('window-profile-changing', { senderId: 7 })
    const meanwhile = released()
    gui.emit('window-session-reopened', { senderId: 7 })
    return { meanwhile, after: released() }
  }
  const released = () => {
    return contents.send.mock.calls.filter(([, sent]) => (sent as { type: string }).type === 'released').map(([, sent]) => (sent as { runtimeId: string }).runtimeId)
  }
  return { request, mounted, pictures, mount, mountThread, save, saved, serviceRestarts, close: () => window.emit('closed') }
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 7)])
let folder: string
let copy: string
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'mousse-applet-remote-'))
  copy = join(folder, 'copy')
  writeFileSync(copy, PNG)
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(folder, { recursive: true, force: true })
})

describe('an applet of another computer’s bot in a window', () => {
  it('is read through that bot by its message, and what it saves goes back there', async () => {
    const h = setup({ state: { rent: 900 } })
    const { runtimeId, readOnly } = await h.mount()
    expect(readOnly).toBeUndefined()
    expect(h.request).toHaveBeenCalledWith('bots.remote.applet', { profileId: 'profile-1', botId: BOT, messageId: 'm1', appletId: 'a1', revisionId: 'r1' })
    // No thread of this computer is asked for it.
    expect(h.request.mock.calls.map(([method]) => method)).toEqual(['bots.remote.applet'])
    expect(h.mounted).toEqual([{ source, state: { rent: 900 } }])

    // Its picture from the web comes through the message that shows it, from the copy kept here.
    expect(h.pictures[0]!.addresses).toEqual([PICTURE])
    expect(await h.pictures[0]!.read(PICTURE)).toEqual({ mimeType: 'image/png', data: new Uint8Array(PNG) })
    expect(h.request).toHaveBeenLastCalledWith('bots.remote.webPicture', { profileId: 'profile-1', botId: BOT, messageId: 'm1', src: PICTURE })

    h.save(runtimeId, { rent: 1200 })
    expect(h.request).toHaveBeenLastCalledWith('bots.remote.appletState', { profileId: 'profile-1', botId: BOT, messageId: 'm1', appletId: 'a1', revisionId: 'r1', state: { rent: 1200 } })
    h.close()
  })

  it('shown from the copy while its computer is away: read only, and nothing it changes is saved', async () => {
    const h = setup({ state: { rent: 900 }, readOnly: true })
    const { runtimeId, readOnly } = await h.mount()
    expect(readOnly).toBe(true)
    h.save(runtimeId, { rent: 1 })
    expect(h.request.mock.calls.map(([method]) => method)).toEqual(['bots.remote.applet'])
    h.close()
  })
})

it("a thread's applet reads its picture from the web through that thread, by the applet that shows it", async () => {
  const h = setup({ state: undefined })
  await h.mountThread()
  const picture = await h.pictures[0]!.read(PICTURE)
  expect([picture.mimeType, Buffer.from(picture.data).equals(PNG)]).toEqual(['image/png', true])
  expect(h.request).toHaveBeenLastCalledWith('applets.picture', expect.objectContaining({ threadId: 't1', appletId: 'a1', revisionId: 'r1', src: PICTURE, offset: 0 }))
  h.close()
})

it('starts again from what was saved on another device, and never for what its own page saved', async () => {
  const h = setup({ state: undefined })
  const { runtimeId } = await h.mountThread() as { runtimeId: string }
  h.save(runtimeId, { turn: 1 })
  expect(await h.saved({ turn: 1 })).toEqual([])
  // Played on the phone: the page here is let go, and the window starts it again with the newest.
  expect(await h.saved({ turn: 5 })).toEqual([runtimeId])
  await h.mountThread()
  expect(h.mounted.at(-1)!.state).toEqual({ turn: 5 })
  h.close()
})

it('starts again once the service is back after a restart, as its page from before saves nothing any more', async () => {
  const h = setup({ state: undefined })
  const { runtimeId } = await h.mountThread() as { runtimeId: string }
  expect(h.serviceRestarts()).toEqual({ meanwhile: [], after: [runtimeId] })
  h.close()
})
