
/**
 * The window's reports about its in-app tabs reach the browser host through the registered IPC handlers: the person's
 * use of a tab, a tab moved to another thread or kept in every thread, and a tab opened for an agent. Clear cookies and
 * Clear cache empty the session of the tab's computer, and only a session Mousse makes for the window's profile.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>())
/** What each partition's session was asked to clear. */
const cleared = vi.hoisted(() => [] as Array<[string, string]>)
/** Every page Electron has (`webContents.getAllWebContents`). */
const pages = vi.hoisted(() => [] as unknown[])

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler) }, removeHandler: () => undefined, removeAllListeners: () => undefined, on: () => undefined },
  BrowserWindow: { getAllWindows: () => [] },
  Notification: class {},
  app: { getPath: () => '', getVersion: () => '0.0.0', on: () => undefined },
  shell: {},
  dialog: {},
  clipboard: {},
  nativeTheme: { on: () => undefined },
  screen: { on: () => undefined, getAllDisplays: () => [] },
  session: {
    fromPartition: (partition: string) => ({
      clearStorageData: async (options?: { storages: string[] }) => { cleared.push([partition, options?.storages.join() ?? 'all storage']) },
      clearCache: async () => { cleared.push([partition, 'cache']) },
      clearAuthCache: async () => { cleared.push([partition, 'sign-ins']) }
    })
  },
  webContents: { getAllWebContents: () => pages }
}))

import { registerGuiIpc, type GuiIpcServices } from '../src/main/ipc/registerGuiIpc'
import { WindowRoles } from '../src/main/windows/windowRoles'
import { PresentationState } from '../src/main/mms/PresentationState'
import { ipcResult } from '../src/shared/ipcFailure'

/** Services the handlers under test do not use: every method does nothing. */
const inert = (base: object = {}): object => new Proxy(base, { get: (target, key) => key in target ? (target as Record<PropertyKey, unknown>)[key] : () => undefined })
const host = {
  reportActivity: vi.fn(),
  setTabOwner: vi.fn(),
  registerTab: vi.fn(async () => ({ uiTabId: 'ui_1' }))
}
const sender = { id: 1 }
const invoke = (channel: string, ...args: unknown[]): Promise<unknown> => {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`No handler for ${channel}`)
  return Promise.resolve(handler({ sender, senderFrame: undefined }, ...args)).then(ipcResult)
}

beforeAll(() => {
  registerGuiIpc({
    guiMms: inert({ request: async () => ({}), supports: async () => true, runWithSender: (_sender: unknown, run: () => unknown) => run(), getWindowBinding: () => ({ profileId: 'Work' }) }), presentation: new PresentationState(),
    settings: inert(), browserView: inert(), repoRoot: '', attachedBrowserHost: host
  } as unknown as GuiIpcServices, new WindowRoles())
})
beforeEach(() => { vi.clearAllMocks(); cleared.length = 0 })

describe('the in-app browser\'s IPC handlers', () => {
  it('passes the person\'s use of a tab to the host', async () => {
    await invoke('browser:user-activity', { localTabId: 'tab_a', kind: 'pin', pin: 'address' })
    expect(host.reportActivity).toHaveBeenCalledWith(sender, { localTabId: 'tab_a', kind: 'pin', pin: 'address' })
  })

  it('passes a tab moved to a thread, or kept in every thread, to the host', async () => {
    await invoke('browser:tab-owner', { localTabId: 'tab_a', threadId: 'thread_2' })
    await invoke('browser:tab-owner', { localTabId: 'tab_a', threadId: null })
    expect(host.setTabOwner.mock.calls).toEqual([[sender, 'tab_a', 'thread_2'], [sender, 'tab_a', null]])
  })

  it('passes a tab the window opened for an agent to the host as one', async () => {
    await invoke('browser:register-tab', { localTabId: 'tab_a', webContentsId: 7, threadId: 'thread_1', agentOpened: true })
    expect(host.registerTab).toHaveBeenCalledWith(sender, { localTabId: 'tab_a', webContentsId: 7, threadId: 'thread_1', agentOpened: true })
  })

  it('refuses fields it does not know', async () => {
    await expect(invoke('browser:tab-owner', { localTabId: 'tab_a', threadId: 'thread_2', extra: true })).rejects.toThrow()
    expect(host.setTabOwner).not.toHaveBeenCalled()
  })
})

describe('clearing browser data', () => {
  const NODE = 'nod_0123456789abcdefghjkmnpqrs'

  it.each([
    ['a tab browsing from this computer', undefined, 'persist:mousse-profile-work'],
    ['a tab of a thread on another computer', NODE, `persist:mousse-profile-work-on-${NODE}`]
  ])("for %s, clears that session's cookies and cache", async (_what, node, partition) => {
    await invoke('browser:clearCookies', node)
    await invoke('browser:clearCache', node)
    expect(cleared).toEqual([[partition, 'cookies'], [partition, 'cache']])
  })

  it.each([
    ['a partition name', `persist:mousse-profile-work-on-${NODE}`],
    ["another profile's partition", 'persist:mousse-profile-other'],
    ['a bad node id', 'nod_short'],
    ['an empty string', ''],
    ['null', null],
    ['a number', 7]
  ])('refuses %s, and clears nothing', async (_what, node) => {
    await expect(invoke('browser:clearCookies', node)).rejects.toThrow()
    await expect(invoke('browser:clearCache', node)).rejects.toThrow()
    expect(cleared).toEqual([])
  })
})

describe('discarding an incognito chat\'s browser session', () => {
  const key = 'incognito-draft-1b2c3d4e.0123456789abcdef'
  const partition = `mousse-incognito-work--${key}`
  /** A page of a window: it goes when closed here, as a page the window already dropped does. */
  const page = (host: unknown, session: object, log: string[], name: string) => {
    const listeners = new Map<string, () => void>()
    const contents = {
      hostWebContents: host, session, destroyed: false,
      isDestroyed: () => contents.destroyed,
      once: (event: string, listener: () => void) => { listeners.set(event, listener) },
      forcefullyCrashRenderer: () => { log.push(`end ${name}`) },
      close: () => { log.push(`close ${name}`); contents.destroyed = true; listeners.get('destroyed')?.() }
    }
    return contents
  }

  it('closes this window\'s pages in it first, then clears its storage, cache and sign-ins, and answers once done', async () => {
    const { markIncognitoSession } = await import('../src/main/browser/incognitoSessions')
    const log: string[] = []
    const secret = {}
    markIncognitoSession(secret as never, key)
    pages.splice(0, pages.length, page(sender, secret, log, 'own page'), page({ id: 2 }, secret, log, 'another window\'s page'), page(sender, {}, log, 'saved page'))
    await invoke('browser:discardIncognito', [key])
    expect(log).toEqual(['close own page'])
    expect(cleared).toEqual([[partition, 'all storage'], [partition, 'cache'], [partition, 'sign-ins']])
  })

  it.each([
    ['a chat id alone, with no random part', ['inc']],
    ['a key with a path in it', ['../x.0123456789abcdef']],
    ['a key that is not a list', key],
    ['too many keys', Array.from({ length: 65 }, () => key)]
  ])('refuses %s, and clears nothing', async (_what, keys) => {
    pages.length = 0
    await expect(invoke('browser:discardIncognito', keys)).rejects.toThrow()
    expect(cleared).toEqual([])
  })
})
