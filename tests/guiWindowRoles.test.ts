import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import type { BrowserWindow, Session, Streams, WebFrameMain } from 'electron'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerGuiIpc, type GuiIpcServices } from '../src/main/ipc/registerGuiIpc'
import { PresentationState } from '../src/main/mms/PresentationState'
import { PillGlobalShortcuts } from '../src/main/pill/globalShortcuts'
import { pasteText, undoPaste } from '../src/main/pill/textDelivery'
import { WindowRoles } from '../src/main/windows/windowRoles'
import { MmsProtocolError } from '../src/mms/protocol/client'
import type { ProtocolEvent } from '../src/mms/protocol/types'
import type { MousseAPI } from '../src/preload'
import type { PasteResult, UndoResult } from '../src/shared/pillTextDelivery'
import { wireEvent, wireMessage } from './fixtures/groups/messages'

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>
const electron = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  windows: [] as BrowserWindow[],
  showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: ['/worktrees'] })),
  openExternal: vi.fn(async (_url: string) => {}),
  preloadInvoke: vi.fn(),
  expose: vi.fn(),
  banners: [] as Array<() => void>,
  sound: vi.fn()
}))
const groupConsent = vi.hoisted(() => vi.fn(async () => false))
vi.mock('../src/main/ipc/groupConsent', () => ({ confirmGroupChange: groupConsent }))

vi.mock('../src/main/pill/textDelivery', () => ({ pasteText: vi.fn(), undoPaste: vi.fn() }))
vi.mock('../src/main/notifications/completionSound', () => ({ playThreadCompletionSound: electron.sound }))
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => electron.handlers.set(channel, handler), removeHandler() {}, removeAllListeners() {}, on() {} },
  ipcRenderer: { invoke: electron.preloadInvoke, on() {} },
  contextBridge: { exposeInMainWorld: electron.expose },
  webFrame: {},
  webUtils: {},
  BrowserWindow: { getAllWindows: () => electron.windows },
  Notification: class {
    static isSupported() { return true }
    private click = () => undefined
    on(event: string, click: () => undefined) { if (event === 'click') this.click = click }
    show() { electron.banners.push(this.click) }
  },
  app: { getPath: () => '', getVersion: () => 'test', on() {} },
  dialog: { showOpenDialog: electron.showOpenDialog },
  shell: { openExternal: electron.openExternal },
  clipboard: {},
  nativeTheme: { on() {} },
  screen: { on() {}, getAllDisplays: () => [] },
  session: {},
  webContents: {}
}))

function testWindow(id: number) {
  return {
    destroyed: false,
    focused: false,
    isDestroyed() { return this.destroyed },
    isFocused() { return this.focused },
    isMinimized: () => true,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    minimize: vi.fn(),
    webContents: Object.assign(new EventEmitter(), { id, send: vi.fn(), isDestroyed: () => false, mainFrame: {} as WebFrameMain })
  }
}

const observe = vi.fn()
const bus = new EventEmitter()
const senderContext = new AsyncLocalStorage<number>()
const oldThreads = [{ id: 't1', name: 'First thread' }]
const request = vi.fn(async (method: string, _params: unknown) => {
  if (method === 'threads.list') return { threads: oldThreads }
  if (method === 'orchestrator.answerQuestions') return { ok: true }
  if (method === 'meetings.active') return { active: senderContext.getStore() === 2 }
  return { connection: senderContext.getStore() }
})
let main: ReturnType<typeof testWindow>
let pill: ReturnType<typeof testWindow>
let preloadSender: ReturnType<typeof testWindow>
let roles: WindowRoles
let pillApi: MousseAPI['pill']
let platformApi: MousseAPI['platformRequest']
let sequence: number
let completedChannels: { system: boolean; toast: boolean; sound: boolean }
let displayHandler: Parameters<Session['setDisplayMediaRequestHandler']>[0]
const openMousse = vi.fn(async (): Promise<BrowserWindow> => main as unknown as BrowserWindow)
const resizePill = vi.fn(() => ({ width: 236, height: 141, beadX: 180, beadY: 0, menuSide: 'below' }))
const dragPill = { dragStart: vi.fn(), dragMove: vi.fn(), dragEnd: vi.fn(() => ({ width: 68, height: 68, beadX: 0, beadY: 0 })) }
const shapePill = { setShape: vi.fn(), setPointerThrough: vi.fn() }
const hidePill = vi.fn(async () => {})
const notifyHideRefused = vi.fn()
const recordingStarted = vi.fn()
const focusForTyping = vi.fn((typing: boolean) => {
  pill.focused = typing
  return true
})

beforeAll(async () => {
  await import('../src/preload/index')
  const api = electron.expose.mock.calls.find(([name]) => name === 'mousse')![1] as MousseAPI
  pillApi = api.pill
  platformApi = api.platformRequest
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(pasteText).mockReset()
  vi.mocked(undoPaste).mockReset()
  bus.removeAllListeners()
  electron.banners.length = 0
  sequence = 0
  completedChannels = { system: true, toast: true, sound: false }
  main = testWindow(1)
  pill = testWindow(2)
  preloadSender = pill
  electron.preloadInvoke.mockImplementation((channel, ...args) => invoke(channel, preloadSender, ...args))
  const mainWindow = main as unknown as BrowserWindow
  const pillWindow = pill as unknown as BrowserWindow
  electron.windows.splice(0, electron.windows.length, mainWindow, pillWindow)
  roles = new WindowRoles(mainWindow)
  roles.register(pillWindow, 'pill')
  const shortcuts = new PillGlobalShortcuts(
    { register: vi.fn(), unregisterAll: vi.fn() },
    {
      platform: 'linux', env: { XDG_SESSION_TYPE: 'wayland', APPIMAGE: '/home/me/My Apps/Mousse.AppImage' },
      isPackaged: true, execPath: '/tmp/.mount_Mousse/mousse'
    },
    vi.fn(), vi.fn()
  )
  registerGuiIpc({
    guiMms: {
      on: bus.on.bind(bus),
      request,
      activityForSender: async () => ({ activity: { t1: 'completed' }, revision: sequence + 1 }),
      snapshotThreadForSender: async () => ({ messages: [], queue: [], activeTurn: { active: false, running: false }, turnState: null, revision: sequence + 1 }),
      runWithSender: (sender: { id: number }, run: () => unknown) => senderContext.run(sender.id, run),
      getCurrentSenderId: () => senderContext.getStore() ?? null,
      getWindowBinding: () => ({ profileId: 'profile' }),
      getWindowBindingForSender: () => ({ profileId: 'profile' })
    },
    settings: { get: () => ({ notifications: { events: { completed: completedChannels, question: { system: true, toast: true, sound: false } } } }) },
    presentation: new PresentationState(),
    browserView: { init() {} },
    warmStart: { observe },
    pill: {
      getWindow: () => ({ window: pillWindow, resize: resizePill, focusForTyping, notifyHideRefused, recordingStarted, ...dragPill, ...shapePill }),
      hide: hidePill,
      openMousse,
      shortcutStatus: () => shortcuts.getStatus()
    },
    systemAudio: {
      session: { setDisplayMediaRequestHandler: (handler: typeof displayHandler) => { displayHandler = handler } },
      isPillFrame: (frame: WebFrameMain) => frame === pill.webContents.mainFrame,
      platform: 'win32'
    },
    repoRoot: ''
  } as unknown as GuiIpcServices, roles)
})

const invoke = (channel: string, window: ReturnType<typeof testWindow>, ...args: unknown[]) =>
  electron.handlers.get(channel)!({ sender: window.webContents, senderFrame: window.webContents.mainFrame }, ...args)

const dictated = 'Hello\nfrom the pill'
const sent = { status: 'sent', undo: { target: '42:123:456' }, clipboard: 'restored', text: dictated } as const
const settingsUrl = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'

it.each(['main window', 'pill without the pill role'])('refuses text delivery calls from the %s', async (caller) => {
  if (caller === 'main window') preloadSender = main
  else roles.register(pill as unknown as BrowserWindow, 'main')

  await expect(pillApi.deliverText(dictated)).rejects.toThrow('only available in the pill')
  await expect(pillApi.undoDelivery()).rejects.toThrow('only available in the pill')
  await expect(pillApi.openInputPermissionSettings()).rejects.toThrow('only available in the pill')
  expect(pasteText).not.toHaveBeenCalled()
  expect(undoPaste).not.toHaveBeenCalled()
  expect(electron.openExternal).not.toHaveBeenCalled()
})

it('refuses an invalid transcript before touching text delivery', async () => {
  await expect(invoke('pill:deliverText', pill, { text: dictated })).rejects.toThrow('must be a string')
  expect(pasteText).not.toHaveBeenCalled()
})

it.each([
  sent,
  { ...sent, clipboard: 'restore-skipped' },
  { ...sent, clipboard: 'changed' },
  { ...sent, clipboard: 'restore-failed' },
  { status: 'copied', reason: 'accessibility', openSettings: settingsUrl, text: dictated },
  { status: 'copied', reason: 'wayland', text: dictated },
  { status: 'failed', reason: 'clipboard-write-failed', text: dictated },
  { status: 'failed', reason: 'clipboard-read-failed', text: dictated },
  { status: 'failed', reason: 'clipboard-changed', text: dictated },
  { status: 'empty' }
] satisfies PasteResult[])('passes through text delivery result %j', async (result) => {
  const text = result.status === 'empty' ? '' : dictated
  vi.mocked(pasteText).mockResolvedValueOnce(result)

  await expect(pillApi.deliverText(text)).resolves.toEqual(result)
  expect(pasteText).toHaveBeenCalledExactlyOnceWith(text)
  expect(focusForTyping).not.toHaveBeenCalled()
  expect(pill.focus).not.toHaveBeenCalled()
})

it('returns focus before sending Paste if the pill was typing', async () => {
  pill.focused = true
  vi.mocked(pasteText).mockImplementationOnce(async () => {
    expect(pill.isFocused()).toBe(false)
    return sent
  })
  await expect(pillApi.deliverText(dictated)).resolves.toEqual(sent)
  expect(focusForTyping).toHaveBeenCalledExactlyOnceWith(false)
})

it('leaves the pill unfocused if typing is requested during delivery', async () => {
  let finishPaste!: (result: PasteResult) => void
  vi.mocked(pasteText).mockReturnValueOnce(new Promise(resolve => { finishPaste = resolve }))
  const delivery = pillApi.deliverText(dictated)
  await expect(pillApi.focusForTyping(true)).resolves.toBe(false)
  expect(pill.isFocused()).toBe(false)

  finishPaste(sent)
  await expect(delivery).resolves.toEqual(sent)
  await expect(pillApi.focusForTyping(true)).resolves.toBe(true)
  expect(pill.isFocused()).toBe(true)
})

it.each([
  { status: 'sent' },
  { status: 'refused', reason: 'target-changed' },
  { status: 'refused', reason: 'accessibility', openSettings: settingsUrl },
] satisfies UndoResult[])('returns the Undo result %j for the last sent transcript', async (result) => {
  vi.mocked(pasteText).mockResolvedValueOnce(sent)
  vi.mocked(undoPaste).mockResolvedValueOnce(result)
  await pillApi.deliverText(dictated)

  await expect(pillApi.undoDelivery()).resolves.toEqual(result)
  expect(undoPaste).toHaveBeenCalledExactlyOnceWith(sent.undo)
  expect(focusForTyping).not.toHaveBeenCalled()
})

it('refuses Undo when no transcript was sent or a newer transcript was copied', async () => {
  const expired = { status: 'refused', reason: 'expired-undo' }
  await expect(pillApi.undoDelivery()).resolves.toEqual(expired)

  vi.mocked(pasteText).mockResolvedValueOnce(sent).mockResolvedValueOnce({
    status: 'copied', reason: 'wayland', text: 'New dictation'
  })
  await pillApi.deliverText(dictated)
  await pillApi.deliverText('New dictation')
  await expect(pillApi.undoDelivery()).resolves.toEqual(expired)
  expect(undoPaste).not.toHaveBeenCalled()
})

it.each([
  ['darwin', true],
  ['win32', false],
  ['linux', false]
] as const)('reports and opens the input permission settings on %s', async (platform, available) => {
  const original = process.platform
  Object.defineProperty(process, 'platform', { value: platform })
  try {
    await expect(pillApi.openInputPermissionSettings()).resolves.toBe(available)
    expect(electron.openExternal.mock.calls).toEqual(available ? [[settingsUrl]] : [])
  } finally {
    Object.defineProperty(process, 'platform', { value: original })
  }
})

it('returns the Wayland launcher from the registered shortcut status handler', async () => {
  await expect(invoke('pill:shortcutStatus', main)).resolves.toMatchObject({
    waylandFallback: true,
    launchCommand: { command: "'/home/me/My Apps/Mousse.AppImage'", isDevelopment: false }
  })
})

it('delivers the daemon refusal to the pill menu and lets the menu turn it off after Stop', async () => {
  hidePill.mockRejectedValueOnce(new MmsProtocolError('meeting_recording', 'Stop the meeting recording first'))
  await expect(invoke('pill:hide', pill)).resolves.toBeUndefined()
  expect(notifyHideRefused).toHaveBeenCalledTimes(1)

  await expect(invoke('pill:hide', pill)).resolves.toBeUndefined()
  expect(hidePill).toHaveBeenCalledTimes(2)
  expect(notifyHideRefused).toHaveBeenCalledTimes(1)
})

it('reads recording state in the calling window profile and forwards changes to its windows', async () => {
  await expect(invoke('meetings:active', pill)).resolves.toBe(true)
  await expect(invoke('meetings:active', main)).resolves.toBe(false)
  const emit = (win: ReturnType<typeof testWindow>, profileId: string) => bus.emit('window-event', {
    senderId: win.webContents.id,
    event: { type: 'meetings.activeChanged', profileId, sequence: ++sequence, data: { active: true } }
  })

  emit(pill, 'other-profile')
  expect(pill.webContents.send).not.toHaveBeenCalled()
  emit(pill, 'profile')
  emit(main, 'profile')
  expect(recordingStarted).toHaveBeenCalledTimes(1)
  expect(pill.webContents.send).toHaveBeenCalledWith('meetings:activeChanged', undefined)
  expect(main.webContents.send).toHaveBeenCalledWith('meetings:activeChanged', undefined)
})

it('refuses another microphone use, ignores foreign or stale releases, and frees a closed window’s claim', async () => {
  const claim = 'speech:claimMicrophone'
  const release = 'speech:releaseMicrophone'
  const { token } = await invoke(claim, main, 'voice chat') as { token: number }
  expect(token).toBeGreaterThan(0)
  await invoke(release, pill, token)
  await expect(invoke(claim, pill, 'meeting')).resolves.toEqual({ holder: 'voice chat' })
  await expect(invoke(claim, main, 'dictation')).resolves.toEqual({ holder: 'voice chat' })

  await invoke(release, main, token)
  await expect(invoke(claim, main, 'dictation')).resolves.toHaveProperty('token')
  await invoke(release, main, token)
  await expect(invoke(claim, pill, 'meeting')).resolves.toEqual({ holder: 'dictation' })
  main.webContents.emit('destroyed')
  await expect(invoke(claim, pill, 'meeting')).resolves.toHaveProperty('token')
})

it('starts a meeting through the calling pill window only when it owns the meeting microphone', async () => {
  await expect(invoke('meetings:start', pill, 'profile', 1, ['microphone'])).rejects.toThrow('must hold the microphone')
  const { token } = await invoke('speech:claimMicrophone', pill, 'meeting') as { token: number }
  await expect(invoke('meetings:start', main, 'profile', token, ['microphone'])).rejects.toThrow('must hold the microphone')
  await expect(invoke('meetings:start', pill, 'profile', token, ['microphone'])).resolves.toEqual({ connection: 2 })
  expect(request).toHaveBeenCalledWith('meetings.start', {
    expectedProfileId: 'profile', sources: ['microphone'], recorder: true
  })
})

it('registers the Windows meeting capture policy on the GUI session', async () => {
  const { token } = await invoke('speech:claimMicrophone', pill, 'meeting') as { token: number }
  await invoke('meetings:start', pill, 'profile', token, ['microphone', 'computerAudio'])
  const requestAudio = (frame: WebFrameMain): Streams | null => {
    const callback = vi.fn<(streams: Streams | null) => void>()
    displayHandler!({ frame, audioRequested: true, videoRequested: false, securityOrigin: 'file://', userGesture: true }, callback)
    expect(callback).toHaveBeenCalledOnce()
    return callback.mock.calls[0][0]
  }
  expect(requestAudio(main.webContents.mainFrame)).toBeNull()
  expect(requestAudio(pill.webContents.mainFrame)).toEqual({ audio: 'loopback' })
})

it.each([
  ['main', 'render-process-gone'],
  ['main', 'did-navigate'],
  ['pill', 'destroyed'],
  ['pill', 'render-process-gone'],
  ['pill', 'did-navigate']
])('frees a %s window’s microphone claim after %s', async (role, event) => {
  const claim = 'speech:claimMicrophone'
  const [owner, other] = role === 'pill' ? [pill, main] : [main, pill]
  await expect(invoke(claim, owner, 'voice chat')).resolves.toHaveProperty('token')
  owner.webContents.emit('did-navigate-in-page')
  owner.webContents.emit('did-frame-navigate')
  other.webContents.emit(event)
  await expect(invoke(claim, other, 'meeting')).resolves.toEqual({ holder: 'voice chat' })
  owner.webContents.emit(event)
  await expect(invoke(claim, other, 'meeting')).resolves.toHaveProperty('token')
})

const deliver = (recipients: Array<ReturnType<typeof testWindow>>, type: ProtocolEvent['type'], data: unknown, threadId = 't1'): void => {
  const event = { type, profileId: 'profile', threadId, sequence: ++sequence, data }
  for (const win of recipients) bus.emit('window-event', { senderId: win.webContents.id, event })
}

it('uses the calling window for the dialog and the daemon request', async () => {
  await expect(invoke('storage:chooseWorktreeFolder', pill)).resolves.toEqual({ ok: true, value: { connection: 2 } })
  expect(electron.showOpenDialog).toHaveBeenCalledWith(pill, expect.any(Object))
  expect(request).toHaveBeenCalledWith('storage.setWorktreeFolder', { folder: '/worktrees' })
})

it('uses the main window for caption controls, even when called from the pill', async () => {
  await invoke('window:minimize', pill)
  expect(main.minimize).toHaveBeenCalledOnce()
  expect(pill.minimize).not.toHaveBeenCalled()
})

it('resizes the pill for a menu and returns the menu side', async () => {
  const size = { layout: 'menu', width: 236, height: 141, beadSize: 56 }
  await expect(invoke('pill:resize', pill, size)).resolves.toMatchObject({ menuSide: 'below' })
  expect(resizePill).toHaveBeenCalledWith(size)
})

it('lets only the pill page drag the pill, by a real screen point', async () => {
  const point = { x: 900.5, y: 312 }
  for (const channel of ['pill:dragStart', 'pill:dragMove', 'pill:dragEnd']) {
    await expect(invoke(channel, main, point)).rejects.toThrow('only available in the pill')
  }
  for (const bad of [undefined, { x: 1 }, { x: Number.NaN, y: 1 }, { x: '1', y: 2 }]) {
    await expect(invoke('pill:dragMove', pill, bad)).rejects.toThrow('screen point')
  }
  expect(dragPill.dragStart).not.toHaveBeenCalled()
  expect(dragPill.dragMove).not.toHaveBeenCalled()
  await invoke('pill:dragStart', pill, point)
  await invoke('pill:dragMove', pill, point)
  expect(dragPill.dragMove).toHaveBeenCalledWith(point)
  await expect(invoke('pill:dragEnd', pill)).resolves.toEqual({ width: 68, height: 68, beadX: 0, beadY: 0 })
  expect(dragPill.dragStart).toHaveBeenCalledOnce()
  expect(dragPill.dragMove).toHaveBeenCalledOnce()
})

it('lets only the pill page set the rectangles that take its clicks', async () => {
  const rects = [{ x: 336, y: 440, width: 56, height: 56 }, { x: 300, y: 500, width: 236, height: 141.5 }]
  await expect(invoke('pill:setShape', main, rects)).rejects.toThrow('only available in the pill')
  await expect(invoke('pill:setPointerThrough', main, true)).rejects.toThrow('only available in the pill')
  const tooMany = Array.from({ length: 33 }, () => rects[0])
  for (const bad of [undefined, {}, tooMany, [{ x: 1, y: 1, width: -1, height: 1 }], [{ x: Number.NaN, y: 1, width: 1, height: 1 }], [null]]) {
    await expect(invoke('pill:setShape', pill, bad)).rejects.toThrow('32 rectangles')
  }
  await expect(invoke('pill:setPointerThrough', pill, 'yes')).rejects.toThrow('clicks go through')
  expect(shapePill.setShape).not.toHaveBeenCalled()
  await invoke('pill:setShape', pill, [{ ...rects[0], extra: 'dropped' }, rects[1]])
  expect(shapePill.setShape).toHaveBeenCalledWith(rects)
  await invoke('pill:setPointerThrough', pill, true)
  expect(shapePill.setPointerThrough).toHaveBeenCalledWith(true)
})

it.each(['pill first', 'main first'])('only the main window announces a completion and receives focus (%s)', (order) => {
  const recipients = order === 'pill first' ? [pill, main] : [main, pill]

  deliver(recipients, 'activity', { state: 'processing' })
  deliver(recipients, 'activity', { state: 'completed' })
  expect(electron.banners).toHaveLength(1)
  expect(main.webContents.send.mock.calls.filter(([channel]) => channel === 'notifications:threadToast'))
    .toEqual([['notifications:threadToast', expect.objectContaining({ threadId: 't1', kind: 'completed' })]])
  expect(pill.webContents.send).not.toHaveBeenCalledWith('notifications:threadToast', expect.anything())
  expect(pill.webContents.send).not.toHaveBeenCalledWith('threads:activity', expect.anything())

  electron.banners[0]()
  expect(main.webContents.send).toHaveBeenCalledWith('app:openThread', 't1')
  expect(pill.webContents.send).not.toHaveBeenCalledWith('app:openThread', 't1')
})

it('says a thread of another computer finished when it was seen there at once, and stopped when it did not finish', () => {
  const kinds = () => main.webContents.send.mock.calls.filter(([channel]) => channel === 'notifications:threadToast').map(([, toast]) => toast.kind)
  deliver([main], 'activity', { state: 'processing' })
  deliver([main], 'activity', { state: 'idle', finished: true })
  expect(kinds()).toEqual(['completed'])
  deliver([main], 'activity', { state: 'processing' })
  deliver([main], 'activity', { state: 'idle' })
  expect(kinds()).toEqual(['completed', 'idle'])
})

it('announces the completion in main after the pill catches up with the finished turn', async () => {
  deliver([main, pill], 'activity', { state: 'processing' })
  bus.emit('window-session-reopened', { senderId: pill.webContents.id })
  await vi.waitFor(() => expect(pill.webContents.send).toHaveBeenCalledWith('bots:changed', {}))

  deliver([main], 'activity', { state: 'completed' })
  expect(electron.banners).toHaveLength(1)
  expect(main.webContents.send).toHaveBeenCalledWith('notifications:threadToast', expect.objectContaining({ threadId: 't1' }))
})

it('has the pill read its open questions again after it reconnects: one closed meanwhile was never told', async () => {
  await invoke('pill:setCurrentThread', pill, 't1')
  bus.emit('window-session-reopened', { senderId: pill.webContents.id })
  await vi.waitFor(() => expect(pill.webContents.send).toHaveBeenCalledWith('orchestrator:openQuestionsChanged', {}))
})

it('keeps the main window’s newer thread list in the warm-start cache when the pill reconnects', async () => {
  const newThreads = [...oldThreads, { id: 't2', name: 'New thread' }]
  deliver([main], 'threads.updated', { threads: newThreads })
  deliver([pill], 'threads.updated', { threads: oldThreads })
  pill.webContents.send.mockClear()
  bus.emit('window-session-reopened', { senderId: pill.webContents.id })
  await vi.waitFor(() => expect(pill.webContents.send).toHaveBeenCalledWith('bots:changed', {}))
  expect(pill.webContents.send).not.toHaveBeenCalledWith('threads:updated', expect.anything())

  expect(observe.mock.calls.filter(([, channel]) => channel === 'threads:updated'))
    .toEqual([['profile', 'threads:updated', newThreads]])
})

it('tells a window that shows Groups which kept messages were deleted, and not the pill', () => {
  const what = { groupId: 'g', channelId: 'c', before: '4' }
  deliver([main, pill], 'ui.notify', { kind: 'groups.forgotten', ...what })
  expect(main.webContents.send).toHaveBeenCalledWith('groups:forgotten', { profileId: 'profile', ...what })
  expect(pill.webContents.send).not.toHaveBeenCalled()
})

it('tells a window that shows Groups in which one a bot changed, with nothing else of it, and not the pill', () => {
  deliver([main, pill], 'ui.notify', { kind: 'groups.bots', groupId: 'g', name: 'River' })
  expect(main.webContents.send).toHaveBeenCalledWith('groups:bots', { groupId: 'g' })
  expect(pill.webContents.send).not.toHaveBeenCalled()
})

it('forwards settings and bots, plus messages, turns and requests of the pill’s current thread', async () => {
  const settings = { pill: { enabled: true } }
  deliver([pill], 'settings.changed', { settings })
  deliver([pill], 'bots.changed', { id: 'bot1' })
  deliver([pill], 'bots.activity', { id: 'bot1', state: 'working' })
  deliver([pill], 'thread.message', { message: { id: 'before-current' } })
  await invoke('pill:setCurrentThread', pill, 't1')
  deliver([pill], 'thread.message', { message: { id: 'message' } })
  deliver([pill], 'thread.message-updated', { message: { id: 'other' } }, 't2')
  const turn = { threadId: 't1', turnId: 'run1', phase: 'thinking' }
  deliver([pill], 'turn.state', { state: turn, snapshot: { t1: turn, t2: { ...turn, threadId: 't2' } } })
  deliver([pill], 'questions.pending', { requestId: 'q1', questions: [], approval: { kind: 'tool' } })
  deliver([pill], 'questions.pending', { requestId: 'q2', questions: [] }, 't2')
  deliver([pill], 'questions.cleared', { requestId: 'q1' })
  deliver([pill], 'projects.updated', { projects: [] })
  await invoke('pill:setCurrentThread', pill, null)
  deliver([pill], 'thread.message', { message: { id: 'after-current' } })

  expect(pill.webContents.send.mock.calls).toEqual([
    ['settings:changed', settings],
    ['bots:changed', { id: 'bot1' }],
    ['bots:activity', { id: 'bot1', state: 'working' }],
    ['orchestrator:thread-message', { threadId: 't1', message: { id: 'message' } }],
    ['orchestrator:turn-state', turn],
    ['orchestrator:questionsPending', { threadId: 't1', requestId: 'q1', questions: [], approval: { kind: 'tool' } }],
    ['orchestrator:questionsCleared', { threadId: 't1', requestId: 'q1' }]
  ])
})

it('forwards the followed bot’s chat rows and home-thread reply to the pill, and stops when it is let go', async () => {
  deliver([pill], 'bots.message', { botId: 'bot1', message: { id: 'before-follow' } })
  await invoke('pill:followBot', pill, { botId: 'bot1', homeThreadId: 'home1' })
  deliver([pill], 'bots.message', { botId: 'bot1', message: { id: 'row' } })
  deliver([pill], 'bots.message', { botId: 'bot2', message: { id: 'other-bot' } })
  deliver([pill], 'thread.message', { message: { id: 'reply' } }, 'home1')
  deliver([pill], 'thread.message-updated', { message: { id: 'reply' } }, 'home1')
  deliver([pill], 'thread.message', { message: { id: 'elsewhere' } }, 't9')
  await invoke('pill:followBot', pill, null)
  deliver([pill], 'bots.message', { botId: 'bot1', message: { id: 'after-follow' } })
  deliver([pill], 'thread.message', { message: { id: 'after-follow' } }, 'home1')

  expect(pill.webContents.send.mock.calls).toEqual([
    ['bots:message', { botId: 'bot1', message: { id: 'row' } }],
    ['orchestrator:thread-message', { threadId: 'home1', message: { id: 'reply' } }],
    ['orchestrator:thread-message-updated', { threadId: 'home1', message: { id: 'reply' } }]
  ])
  await expect(invoke('pill:followBot', main, { botId: 'bot1' })).rejects.toThrow('only available in the pill')
})

it('opens the pill’s bot in the main window', async () => {
  await invoke('pill:openBot', pill, 'bot1')
  expect(openMousse).toHaveBeenCalledOnce()
  expect(main.webContents.send).toHaveBeenCalledWith('notifications:openBot', 'bot1')
})

it('sends the pill’s thread to the main window returned by Open Mousse', async () => {
  main.destroyed = true
  electron.windows.splice(0, electron.windows.length, pill as unknown as BrowserWindow)
  const reopened = testWindow(3)
  openMousse.mockResolvedValueOnce(reopened as unknown as BrowserWindow)

  await invoke('pill:openThread', pill, 't1')
  expect(openMousse).toHaveBeenCalledOnce()
  expect(reopened.webContents.send).toHaveBeenCalledWith('app:openThread', 't1')
  expect(pill.webContents.send).not.toHaveBeenCalled()
  expect(request.mock.calls.some(([method]) => method.startsWith('thread'))).toBe(false)
})

it('refuses pill calls from main and refuses selection calls from the pill', async () => {
  await expect(invoke('pill:openThread', main, 't1')).rejects.toThrow('only available in the pill')
  await expect(invoke('threads:select', pill, 't1')).rejects.toThrow('Open the thread in Mousse')
  await expect(invoke('threads:fork', pill, 't1')).rejects.toThrow('Open the thread in Mousse')
  expect(openMousse).not.toHaveBeenCalled()
  expect(request.mock.calls.some(([method]) => method.startsWith('thread'))).toBe(false)
  expect(main.webContents.send).not.toHaveBeenCalledWith('thread:selected', expect.anything())
})

it('tells of a workflow step that asks on a thread at rest, once', () => {
  const ask = () => deliver([main, pill], 'activity', { state: 'awaiting_input' }, 't2')
  ask()
  ask()
  expect(electron.banners).toHaveLength(1)
})

it('an answer to a workflow step leaves a thread whose turn is over at rest', async () => {
  await invoke('orchestrator:sendToThread', main, 't3', { content: '/invoices' })
  deliver([main, pill], 'activity', { state: 'completed' }, 't3')
  main.webContents.send.mockClear()
  await invoke('orchestrator:answerQuestions', main, 'wf_1', { step: 'allow' }, 't3')
  expect(main.webContents.send.mock.calls.filter(([channel]) => String(channel).startsWith('threads:activity'))).toEqual([])
})

describe('a voice chat speaks its replies instead of alerting', () => {
  const toasts = () => main.webContents.send.mock.calls.filter(([channel]) => channel === 'notifications:threadToast')
  const alerts = () => electron.banners.length + toasts().length + electron.sound.mock.calls.length
  const voiceChat = async (win: ReturnType<typeof testWindow>, conversation: unknown) => {
    const { token } = await invoke('speech:claimMicrophone', win, 'voice chat') as { token: number }
    await invoke('speech:voiceConversation', win, token, conversation)
    return token
  }
  const finish = (threadId = 't1', state = 'completed') => {
    deliver([main, pill], 'activity', { state: 'processing' }, threadId)
    deliver([main, pill], 'activity', { state }, threadId)
  }

  // Each way a finished turn reaches the person: a banner carrying the sound, toast and banner, or the sound alone.
  it.each([
    ['pill', { system: true, toast: true, sound: true }],
    ['pill', { system: false, toast: false, sound: true }],
    ['main', { system: true, toast: true, sound: true }],
    ['main', { system: false, toast: false, sound: true }]
  ] as const)('a %s voice chat’s finished reply alerts nothing and is seen (%o)', async (where, channels) => {
    completedChannels = { ...channels }
    finish()
    expect(alerts()).toBeGreaterThan(0)
    electron.banners.length = 0
    vi.clearAllMocks()

    await voiceChat(where === 'pill' ? pill : main, { threadId: 't1' })
    finish()
    expect(alerts()).toBe(0)
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('threads.markSeen', { threadId: 't1' }))
  })

  it('still alerts for another thread', async () => {
    await voiceChat(pill, { threadId: 't1' })
    finish('t2')
    expect(electron.banners).toHaveLength(1)
    expect(toasts()).toEqual([['notifications:threadToast', expect.objectContaining({ threadId: 't2' })]])
  })

  it.each([
    ['End releases its claim', (token: number) => invoke('speech:releaseMicrophone', pill, token)],
    ['its window closes', () => { pill.webContents.emit('destroyed') }],
    ['it has no thread yet', () => invoke('speech:voiceConversation', pill, -1, { threadId: 't1' })]
  ])('alerts as usual once %s', async (_case, change) => {
    const token = _case === 'it has no thread yet'
      ? (await invoke('speech:claimMicrophone', pill, 'voice chat') as { token: number }).token
      : await voiceChat(pill, { threadId: 't1' })
    await change(token)
    finish()
    expect(electron.banners).toHaveLength(1)
  })

  it('lets only the window holding the voice chat claim name its conversation', async () => {
    const { token } = await invoke('speech:claimMicrophone', pill, 'voice chat') as { token: number }
    await invoke('speech:voiceConversation', main, token, { threadId: 't1' })
    finish()
    expect(electron.banners).toHaveLength(1)
  })

  it('announces a question once per voice chat, then again in the next one', async () => {
    const token = await voiceChat(pill, { threadId: 't1' })
    finish('t1', 'awaiting_input')
    finish('t1', 'awaiting_input')
    expect(electron.banners).toHaveLength(1)

    await invoke('speech:releaseMicrophone', pill, token)
    await voiceChat(pill, { threadId: 't1' })
    finish('t1', 'awaiting_input')
    expect(electron.banners).toHaveLength(2)
  })

  it('shows a daemon telling once and keeps the bot in voice chat quiet', async () => {
    const reply = (botId: string, id: string) => {
      const message = { seq: 1, id, at: new Date().toISOString(), author: 'bot', kind: 'text', text: 'Done.', chips: [] }
      deliver([main], 'bots.message', { botId, message })
      expect(main.webContents.send).toHaveBeenCalledWith('bots:message', { botId, message })
      expect(electron.banners).toHaveLength(0)
      return {
        id: `tell-${id}`, rows: [{ botId, messageId: id, seq: 1, tell: 'now' }],
        title: 'Helper', body: 'Done.', kind: 'completed', sound: false
      }
    }
    await voiceChat(main, { botId: 'b1' })
    deliver([main], 'bots.tell', reply('b1', 'm1'))
    expect(electron.banners).toHaveLength(0)
    deliver([main, main], 'bots.tell', reply('b2', 'm2'))
    expect(electron.banners).toHaveLength(1)
    electron.banners[0]!()
    expect(main.webContents.send).toHaveBeenCalledWith('notifications:openBot', 'b2')
  })
})

describe('a message in a Group', () => {
  const at = { groupId: 'a'.repeat(32), channelId: 'b'.repeat(32) }
  let head: number
  const latest = () => wireMessage({ sequence: String(head), memberId: 'ana', text: 'hello' })
  beforeEach(() => {
    head = 0
    completedChannels.sound = true
    request.mockImplementation(async (method: string, _params: unknown): Promise<any> => {
      if (method === 'groups.capabilities') return { capabilities: ['groups.messages.get'] }
      if (method === 'groups.channels.info') return { name: 'general', muted: false, unread: 1 }
      if (method === 'groups.messages.get') return { messages: [latest()], gone: [] }
      if (method === 'groups.info') return { name: 'Design', myMemberId: 'me', members: [], bots: [], channels: [{ channelId: at.channelId, unread: 1 }] }
      return { connection: senderContext.getStore() }
    })
  })
  const hear = async (senderId = 1) => {
    const known = String(head++)
    bus.emit('window-connection-event', { senderId, event: { type: 'groups.watch', profileId: 'profile', data: { ...wireEvent(at, latest()), known } } })
    await new Promise((resolve) => setTimeout(resolve))
  }

  it('keeps the audience in the requesting app window and blocks unprompted role edits in preload', async () => {
    const request = { method: 'groups.audience', params: at }
    await expect(invoke('platform:request', pill, request)).resolves.toMatchObject({ ok: false })
    await expect(invoke('platform:request', main, request)).resolves.toMatchObject({ ok: true, value: { connection: 1 } })
    await expect(platformApi.request('groups.roles.remove', {})).rejects.toMatchObject({ code: 'not_confirmed' })
    expect(electron.preloadInvoke).not.toHaveBeenCalled()
  })

  it('trusts only the server reviewed in this window after a fresh system confirmation', async () => {
    const candidate = { host: 'groups.example', fingerprint: 'f'.repeat(64), candidateId: 'a'.repeat(32),
      network: 'public', expires: Date.now() + 60_000 }
    const review = () => invoke('platform:request', main, { method: 'groups.server.review', params: { locator: 'test' } })
    const params = { operationId: 'trust-1', candidateId: candidate.candidateId, fingerprint: candidate.fingerprint }
    const trust = (input = params) => invoke('platform:request', main, { method: 'groups.server.trust', params: input })
    const writes: unknown[] = []
    request.mockImplementation(async (method, input): Promise<any> => {
      if (method === 'groups.capabilities') return { capabilities: ['groups.server.review', 'groups.server.trust'] }
      if (method === 'groups.server.review') return candidate
      if (method === 'groups.server.trust') writes.push(input)
      return { state: 'trusted' }
    })
    main.focused = true
    await expect(trust()).resolves.toMatchObject({ ok: false })
    await review()
    await expect(trust({ ...params, fingerprint: 'b'.repeat(64) })).resolves.toMatchObject({ ok: false })
    groupConsent.mockResolvedValueOnce(false)
    await expect(trust()).resolves.toMatchObject({ ok: false })
    expect(groupConsent).toHaveBeenLastCalledWith(main, expect.objectContaining({ network: 'public' }))
    candidate.network = 'private'
    await review()
    groupConsent.mockImplementationOnce(async () => { await review(); return true })
    await expect(trust()).resolves.toMatchObject({ ok: false })
    expect(writes).toEqual([])
    groupConsent.mockResolvedValueOnce(true)
    await expect(trust()).resolves.toMatchObject({ ok: true })
    expect(groupConsent).toHaveBeenLastCalledWith(main, expect.objectContaining({ network: 'private' }))
    await expect(trust()).resolves.toMatchObject({ ok: false })
    expect(writes).toEqual([params])
    groupConsent.mockClear()
  })

  it('requires the focused main window and fresh native consent before a Group role change', async () => {
    const method = 'groups.roles.remove'
    const params = { groupId: at.groupId, roleId: 'c'.repeat(32), expectedVersion: 2, opId: 'remove' }
    const change = () => invoke('platform:request', main, { method, params })
    const changed: unknown[] = []
    let enabled = false
    request.mockImplementation(async (op, input): Promise<any> => {
      if (op === 'groups.capabilities') return { capabilities: enabled ? [method] : [] }
      if (op === method) changed.push(input)
      return {}
    })
    main.focused = true
    await expect(change()).resolves.toMatchObject({ ok: false })
    expect(groupConsent).not.toHaveBeenCalled()
    enabled = true
    await expect(change()).resolves.toMatchObject({ ok: false })
    groupConsent.mockImplementationOnce(async () => { main.focused = false; return true })
    await expect(change()).resolves.toMatchObject({ ok: false })
    expect(changed).toEqual([])
    main.focused = true
    await expect(change()).resolves.toMatchObject({ ok: false, error: { code: 'not_confirmed' } })
    groupConsent.mockResolvedValueOnce(true)
    await expect(change()).resolves.toMatchObject({ ok: true })
    expect(changed).toEqual([params])
  })

  describe("a tool given to a bot in a channel", () => {
    const method = 'groups.channelTools.save'
    const gives = { ...at, botId: 'c'.repeat(32), tools: [{ serverId: 'mail', tool: 'read', digest: 'd'.repeat(64) }] }
    let saved: unknown[]
    const save = (params: object = gives, from = main) => invoke('platform:request', from, { method, params })
    beforeEach(() => {
      saved = []
      main.focused = true
      groupConsent.mockClear()
      // The Groups client does not know of these tools: they are kept by Mousse.
      request.mockImplementation(async (op, input): Promise<any> => {
        if (op === 'groups.capabilities') return { capabilities: [] }
        if (op === method) saved.push(input)
        return { version: 'v1' }
      })
    })

    it('is sent once the system confirmed it, exactly as it was asked for', async () => {
      groupConsent.mockResolvedValueOnce(true)
      await expect(save()).resolves.toMatchObject({ ok: true, value: { version: 'v1' } })
      expect(groupConsent).toHaveBeenCalledTimes(1)
      expect(saved).toEqual([gives])
    })

    it('is not sent when the check is refused, cancelled or fails, and a repeat asks again', async () => {
      groupConsent.mockResolvedValueOnce(false)
      await expect(save()).resolves.toMatchObject({ ok: false, error: { code: 'not_confirmed' } })
      groupConsent.mockRejectedValueOnce(new Error('no answer'))
      await expect(save()).resolves.toMatchObject({ ok: false })
      expect(saved).toEqual([])
      groupConsent.mockResolvedValueOnce(true)
      await expect(save()).resolves.toMatchObject({ ok: true })
      expect(groupConsent).toHaveBeenCalledTimes(3)
    })

    it('is not sent from a window behind another, one that lost focus during the check, or the pill', async () => {
      main.focused = false
      await expect(save()).resolves.toMatchObject({ ok: false, error: { code: 'not_confirmed' } })
      expect(groupConsent).not.toHaveBeenCalled()
      main.focused = true
      groupConsent.mockImplementationOnce(async () => { main.focused = false; return true })
      await expect(save()).resolves.toMatchObject({ ok: false, error: { code: 'not_confirmed' } })
      main.focused = pill.focused = true
      await expect(save(gives, pill)).resolves.toMatchObject({ ok: false, error: { code: 'access_denied' } })
      expect(saved).toEqual([])
    })

    it('is not sent when the window closed during the check', async () => {
      groupConsent.mockImplementationOnce(async () => { main.destroyed = true; return true })
      await expect(save()).resolves.toMatchObject({ ok: false })
      expect(saved).toEqual([])
    })

    it('tells the window when what it was made for is not there any more', async () => {
      groupConsent.mockResolvedValueOnce(true)
      request.mockImplementation(async (op): Promise<any> => {
        if (op === method) throw new MmsProtocolError('stale_revision', 'Changed')
        return { capabilities: [] }
      })
      await expect(save()).resolves.toMatchObject({ ok: false, error: { code: 'stale_revision' } })
    })

    it('is taken away without the check, and only a plain yes to that counts', async () => {
      const removes = { ...gives, tools: [], removing: true }
      await expect(save(removes)).resolves.toMatchObject({ ok: true })
      expect(groupConsent).not.toHaveBeenCalled()
      for (const removing of ['true', 1, false]) await expect(save({ ...gives, removing })).resolves.toMatchObject({ ok: false })
      expect(groupConsent).toHaveBeenCalledTimes(3)
      expect(saved).toEqual([removes])
    })

    it('needs a press in the window', async () => {
      await expect(platformApi.request(method, gives as never)).rejects.toMatchObject({ code: 'not_confirmed' })
      expect(electron.preloadInvoke).not.toHaveBeenCalled()
    })
  })

  it.each<[string, object]>([
    ['groups.access.list', { groupId: at.groupId }],
    ['groups.access.revoke', { groupId: at.groupId, account: 'me', botId: 'c'.repeat(32), channelId: at.channelId }]
  ])('%s is answered only in the main window that is still open', async (method, params) => {
    const asked: unknown[] = []
    request.mockImplementation(async (op, input): Promise<any> => {
      if (op === method) asked.push(input)
      return {}
    })
    const ask = (from = main) => invoke('platform:request', from, { method, params })
    await expect(ask(pill)).resolves.toMatchObject({ ok: false, error: { code: 'access_denied' } })
    main.destroyed = true
    await expect(ask()).resolves.toMatchObject({ ok: false, error: { code: 'access_denied' } })
    expect(asked).toEqual([])
    main.destroyed = false
    await expect(ask()).resolves.toMatchObject({ ok: true })
    expect(asked).toEqual([params])
    // Nothing here gives a bot anything, so no system check is asked for.
    expect(groupConsent).not.toHaveBeenCalled()
  })

  it.each<[string, object, boolean]>([
    ['groups.approvals.decide', { approvalId: 'a', opId: 'o', digest: 'd', decision: 'once' }, true],
    ['groups.approvals.decide', { approvalId: 'a', opId: 'o', digest: 'd', decision: 'today' }, true],
    ['groups.approvals.decide', { approvalId: 'a', opId: 'o', digest: 'd', decision: 'reject' }, false],
    ['groups.approvals.decide', { approvalId: 'a', opId: 'o', digest: 'd', decision: ['reject'] }, true],
    ['groups.approvals.revise', { approvalId: 'a', opId: 'o', digest: 'd', text: 'no' }, true],
    ['groups.approvals.end', { approvalId: 'a', opId: 'o' }, false],
    ['groups.requests.confirm', { groupId: 'g', requestId: 'r', opId: 'o', digest: 'd', yes: true }, true],
    ['groups.requests.confirm', { groupId: 'g', requestId: 'r', opId: 'o', digest: 'd', yes: false }, false],
    ['groups.requests.confirm', { groupId: 'g', requestId: 'r', opId: 'o', digest: 'd' }, true],
    ['groups.requests.mine', { groupId: 'g', requestId: 'r', opId: 'o', yes: false }, true],
    ['groups.rights.agree', { groupId: 'g', botId: 'b', agreementId: 'a', opId: 'o', expectedVersion: 1, yes: false }, false],
    ['groups.rights.save', { groupId: 'g', botId: 'b', opId: 'o', expectedVersion: 1, yes: false, decision: 'reject' }, true]
  ])('%s %j asks the system for the person: %s', async (method, params, asks) => {
    const changed: unknown[] = []
    request.mockImplementation(async (op, input): Promise<any> => {
      if (op === 'groups.capabilities') return { capabilities: [method] }
      if (op === method) changed.push(input)
      return {}
    })
    const change = () => invoke('platform:request', main, { method, params })
    // Without the window in front even a no is not taken.
    main.focused = false
    await expect(change()).resolves.toMatchObject({ ok: false, error: { code: 'not_confirmed' } })
    main.focused = true
    groupConsent.mockClear()
    await expect(change()).resolves.toMatchObject({ ok: !asks })
    expect(groupConsent).toHaveBeenCalledTimes(asks ? 1 : 0)
    expect(changed).toEqual(asks ? [] : [params])
  })

  it('is alerted by the main window, not the pill, and a click opens its channel there', async () => {
    await hear(2)
    expect(electron.banners).toHaveLength(0)
    await hear()
    expect(electron.banners).toHaveLength(1)
    expect(main.focus).not.toHaveBeenCalled()
    electron.banners[0]!()
    expect(main.restore).toHaveBeenCalled()
    expect(main.focus).toHaveBeenCalled()
    expect(main.webContents.send).toHaveBeenLastCalledWith('notifications:openGroup', at)
  })

  it.each<[string, () => unknown]>([
    ['is muted in this app', () => invoke('platform:request', main, { method: 'groups.channels.mute', params: { ...at, opId: 'c'.repeat(32), muted: true } })],
    ['is no longer open to this person', () => bus.emit('window-event', { senderId: 1, event: { type: 'ui.notify', profileId: 'profile', sequence: ++sequence, data: { kind: 'groups.forgotten', ...at } } })]
  ])('is not alerted when its channel %s while its text is being read', async (_name, happen) => {
    const answer = request.getMockImplementation()!
    const text = Promise.withResolvers<void>()
    request.mockImplementation(async (method: string, params: unknown): Promise<any> => {
      if (method === 'groups.messages.get') await text.promise
      return answer(method, params)
    })
    await hear()
    await happen()
    text.resolve()
    await new Promise((resolve) => setTimeout(resolve))
    expect(electron.banners).toHaveLength(0)
    await hear()
    expect(electron.banners).toHaveLength(1)
  })

  it('stays quiet only while its channel is on screen in a focused window', async () => {
    await invoke('notifications:viewGroup', main, at)
    main.focused = true
    await hear()
    expect(electron.banners).toHaveLength(0)
    main.focused = false
    await hear()
    expect(electron.banners).toHaveLength(1)
    main.focused = true
    await invoke('notifications:viewGroup', main, null)
    await hear()
    expect(electron.banners).toHaveLength(2)
  })
})
