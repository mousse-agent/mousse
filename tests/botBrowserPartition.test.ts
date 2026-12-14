import { EventEmitter } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttachedBrowserCommand } from '../src/mms/protocol/connectionCommands'
import type { BrowserSessionRecord, BrowserWorkerRequest } from '../src/shared/browser/types'
import { FakeDebugger } from './fixtures/agent-platform/electron-attached-browser/fakeGuest'
import { makeBrowserCommandTempRoot, removeBrowserCommandTempRoot } from './fixtures/agent-platform/browser-command-transport/ownedTemp'

const electronState = vi.hoisted(() => ({ partition: {} }))
vi.mock('electron', () => ({ session: { fromPartition: () => electronState.partition } }))

import { botBrowserPartition, parseBotBrowserPartition } from '../src/shared/browser/botTabs'
import { guestPartition } from '../src/shared/browser/remoteTabs'
import { AttachedBrowserHost, BOT_PAGE_SETTLE_MS } from '../src/main/browser/AttachedBrowserHost'
import { botHomeThreadOfGuest, drainBotPartitionPurges, markBotSession, purgeBotBrowserPartition } from '../src/main/browser/botPartitions'
import { prepareBrowserGuestSession } from '../src/main/browser/browserGuestPreload'
import { MmsBrowserService } from '../src/mms/browser/MmsBrowserService'
import { BrowserArtifactService } from '../src/mms/browser/BrowserArtifactService'
import { BotStore } from '../src/mms/bots/store/BotStore'

const PROFILE = '22222222-2222-4222-8222-222222222222'
const HOME = '33333333-3333-4333-8333-333333333333'
const OTHER = '44444444-4444-4444-8444-444444444444'
const BOT_PARTITION = `persist:mousse-profile-${PROFILE}-bot-${HOME}`

const roots: string[] = []
const ownedRoots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  for (const root of ownedRoots.splice(0)) removeBrowserCommandTempRoot(root)
})

describe('a bot\'s browser partition name', () => {
  it('is keyed on the home thread and parses back; anything else is not a bot partition', () => {
    expect(botBrowserPartition(PROFILE.toUpperCase(), HOME)).toBe(BOT_PARTITION)
    expect(parseBotBrowserPartition(BOT_PARTITION)).toEqual({ profileId: PROFILE, homeThreadId: HOME })
    expect(botBrowserPartition(PROFILE, 'my-bot')).toBeUndefined()
    expect(botBrowserPartition(PROFILE, `${HOME}/../x`)).toBeUndefined()
    expect(botBrowserPartition('default', HOME)).toBeUndefined()
    for (const bad of [
      `persist:mousse-profile-${PROFILE}-bot-my-bot`,
      `persist:mousse-profile-${PROFILE}-bot-${HOME}/../../x`,
      `persist:mousse-profile-${PROFILE}-bot-A${HOME.slice(1)}`,
      `persist:mousse-profile-${PROFILE}-bot-${HOME}-bot-${OTHER}`,
      `mousse-profile-${PROFILE}-bot-${HOME}`,
      `persist:mousse-profile-${PROFILE}`,
      42
    ]) expect(parseBotBrowserPartition(bad)).toBeUndefined()
  })

  it('is accepted for a guest only when valid and of the window\'s profile; a malformed one is refused, not widened', () => {
    expect(guestPartition(PROFILE, BOT_PARTITION)).toEqual({ partition: BOT_PARTITION, botHomeThreadId: HOME })
    expect(guestPartition(OTHER, BOT_PARTITION)).toBeUndefined()
    expect(guestPartition(PROFILE, `persist:mousse-profile-${PROFILE}-bot-slug`)).toBeUndefined()
    expect(guestPartition(PROFILE, `persist:mousse-profile-${PROFILE}-bot-${HOME}/../x`)).toBeUndefined()
    // The profile's own tabs are unchanged.
    expect(guestPartition(PROFILE, undefined)).toEqual({ partition: `persist:mousse-profile-${PROFILE}` })
  })

  it('gets the Chrome User-Agent and the browser preload like every other in-app session', () => {
    let ua = 'Mozilla/5.0 Chrome/140.0.7339.5 Mousse/1.0.0 Electron/38.0.0 Safari/537.36'
    const scripts: Array<{ id: string }> = []
    const botSession = { getUserAgent: () => ua, setUserAgent: (next: string) => { ua = next }, getPreloadScripts: () => scripts,
      registerPreloadScript: (script: { id: string }) => { scripts.push(script); return script.id },
      webRequest: { onBeforeSendHeaders: vi.fn() }, setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() }
    prepareBrowserGuestSession(botSession as never, { filePath: '/app/out/preload/browserGuest.cjs', platform: 'linux', chromeVersion: '140.0.7339.5' })
    expect(ua).toBe('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36')
    expect(botSession.webRequest.onBeforeSendHeaders).toHaveBeenCalledTimes(1)
    expect(scripts).toHaveLength(1)
    markBotSession(botSession as never, HOME)
    expect(botHomeThreadOfGuest({ session: botSession } as never)).toBe(HOME)
    expect(botHomeThreadOfGuest({ session: {} } as never)).toBeUndefined()
  })
})

class Contents extends EventEmitter {
  readonly debugger: FakeDebugger
  readonly session = electronState.partition
  destroyed = false
  readonly sent: Array<{ channel: string; payload: unknown }> = []
  constructor(readonly id: number, readonly hostWebContents: Contents | null, readonly page: ConstructorParameters<typeof FakeDebugger>[0]) {
    super(); this.debugger = new FakeDebugger(page)
  }
  isDestroyed() { return this.destroyed }
  getURL() { return this.page.url }
  getTitle() { return this.page.title }
  send(channel: string, payload: unknown) { this.sent.push({ channel, payload }) }
  destroy() { this.destroyed = true; this.page.destroyed = true; this.emit('destroyed') }
}

describe('main keeps a bot\'s tab in its home thread', () => {
  const page = (title: string) => ({ url: 'http://127.0.0.1/page', title, nameValue: '', result: '', posts: 0, cookie: '', destroyed: false, loaderId: title, frameId: title })
  async function window(gate?: { botTab?: () => Promise<void> }) {
    const artifactRoot = await mkdtemp(join(tmpdir(), 'mousse-bot-host-'))
    roots.push(artifactRoot)
    const binding = { profileId: PROFILE, epoch: 7 }
    const registrations = new Map<string, { registrationId: string; registrationEpoch: number; uiTabId: string; closureToken: string }>()
    const requests: Array<[string, unknown]> = []
    const botGuests = new Map<unknown, string>()
    const host = new AttachedBrowserHost({
      binding: () => binding,
      request: async (_sender, method, raw) => {
        requests.push([method, raw])
        const params = raw as { registrationId: string; registrationEpoch: number; uiTabId: string; closureToken: string }
        if (method === 'browser.attachments.register') {
          registrations.set(params.uiTabId, params)
          return { ...params, profileId: binding.profileId, profileEpoch: binding.epoch, artifactRoot }
        }
        if (method === 'browser.attachments.botTab') await gate?.botTab?.()
        return { ok: true }
      }
    }, { botHomeThreadOf: (guest) => botGuests.get(guest) })
    const owner = new Contents(30, null, page('owner'))
    let nextId = 31
    const tab = async (localTabId: string, threadId?: string, bot: boolean | string = false, agentOpened = false, kept = false) => {
      const guest = new Contents(nextId++, owner, page(localTabId))
      if (bot) botGuests.set(guest, typeof bot === 'string' ? bot : HOME)
      host.observeGuest(owner as never, guest as never)
      const { uiTabId } = await host.registerTab(owner as never, { localTabId, webContentsId: guest.id, ...(threadId ? { threadId } : {}), ...(agentOpened ? { agentOpened: true } : {}), ...(kept ? { kept: true } : {}) })
      return { guest, uiTabId }
    }
    const invoke = (uiTabId: string, method: BrowserWorkerRequest['method'], params: Record<string, unknown>) => host.handleCommand(owner as never, {
      commandId: `command_${randomUUID()}`, ...registrations.get(uiTabId)!, profileId: binding.profileId, profileEpoch: binding.epoch,
      request: { version: 1, id: `request_${randomUUID()}`, profileId: binding.profileId, method, params } as BrowserWorkerRequest
    } satisfies AttachedBrowserCommand, new AbortController().signal)
    return { host, owner, requests, tab, invoke }
  }

  it('binds the tab to the bot from its real session and tells the daemon', async () => {
    const w = await window()
    const bot = await w.tab('local_bot', undefined, true)
    expect(w.requests).toContainEqual(['browser.attachments.register', expect.objectContaining({ uiTabId: bot.uiTabId, threadId: HOME, botHomeThreadId: HOME })])
    await expect(w.tab('local_bot_2', OTHER, true)).rejects.toThrow('home thread')
    await w.host.shutdown()
  })

  it('closes a bot run\'s own tab with its session, even as its only tab; never a tab its owner opened', async () => {
    const w = await window()
    const closeCommands = () => w.owner.sent.filter((item) => item.channel === 'browser:tab-command' && (item.payload as { kind: string }).kind === 'close')
    const runTab = await w.tab('local_run', HOME, true, true)
    const opened = await w.invoke(runTab.uiTabId, 'session.open', { uiTabId: runTab.uiTabId, threadId: HOME })
    const sessionId = (opened.result as { session: BrowserSessionRecord }).session.id
    expect((await w.invoke(runTab.uiTabId, 'session.close', { sessionId, closeTab: true })).error).toBeUndefined()
    expect(closeCommands()).toEqual([{ channel: 'browser:tab-command', payload: { kind: 'close', localTabId: 'local_run' } }])
    const ownerTab = await w.tab('local_signed_in', HOME, true)
    const again = await w.invoke(ownerTab.uiTabId, 'session.open', { uiTabId: ownerTab.uiTabId, threadId: HOME })
    await w.invoke(ownerTab.uiTabId, 'session.close', { sessionId: (again.result as { session: BrowserSessionRecord }).session.id, closeTab: true })
    expect(closeCommands()).toHaveLength(1)
    await w.host.shutdown()
  })

  it('a later turn of the bot closes any tab of its own browser, even one its owner opened; never another bot\'s, nor the owner\'s own', async () => {
    const w = await window()
    const closeCommands = () => w.owner.sent.filter((item) => item.channel === 'browser:tab-command' && (item.payload as { kind: string }).kind === 'close')
      .map((item) => (item.payload as { localTabId: string }).localTabId)
    const dashboard = await w.tab('local_dashboard', HOME, true, true)
    const anchor = await w.tab('local_anchor', HOME, true, true)
    await w.tab('local_signed_in', HOME, true)
    await w.tab('local_other_bot', OTHER, OTHER, true)
    await w.tab('local_owner', OTHER)
    // The earlier turn opened the dashboard; its session ended with it, and the tab stayed open.
    const earlier = await w.invoke(dashboard.uiTabId, 'session.open', { uiTabId: dashboard.uiTabId, threadId: HOME, runId: 'run_work' })
    expect((await w.invoke(dashboard.uiTabId, 'session.close', { sessionId: (earlier.result as { session: BrowserSessionRecord }).session.id })).error).toBeUndefined()
    expect(closeCommands()).toEqual([])
    // A later chat turn: a session of its own, on another of the bot's tabs.
    const later = await w.invoke(anchor.uiTabId, 'session.open', { uiTabId: anchor.uiTabId, threadId: HOME, runId: 'run_chat' })
    const sessionId = (later.result as { session: BrowserSessionRecord }).session.id
    const listed = (await w.invoke(anchor.uiTabId, 'tabs.list', { sessionId })).result as { tabs: Array<{ id: string; title: string }> }
    // Another bot's tab and the owner's own tab are not even listed to it.
    expect(listed.tabs.map((tab) => tab.title).sort()).toEqual(['local_anchor', 'local_dashboard', 'local_signed_in'])
    const tabOf = (title: string) => listed.tabs.find((tab) => tab.title === title)!.id
    expect((await w.invoke(anchor.uiTabId, 'tabs.close', { sessionId, tabId: tabOf('local_dashboard') })).error).toBeUndefined()
    // A tab its owner opened in the bot's browser is the bot's too (its work, a subagent's, goes through the bot's home).
    expect((await w.invoke(anchor.uiTabId, 'tabs.close', { sessionId, tabId: tabOf('local_signed_in') })).error).toBeUndefined()
    expect(closeCommands()).toEqual(['local_dashboard', 'local_signed_in'])
    // An ordinary thread's agent still closes only its own agents' tabs.
    const plain = await w.tab('local_plain', 'thread_plain', false, true)
    await w.tab('local_person', 'thread_plain')
    const other = await w.invoke(plain.uiTabId, 'session.open', { uiTabId: plain.uiTabId, threadId: 'thread_plain' })
    const otherId = (other.result as { session: BrowserSessionRecord }).session.id
    const otherTabs = ((await w.invoke(plain.uiTabId, 'tabs.list', { sessionId: otherId })).result as { tabs: Array<{ id: string; title: string }> }).tabs
    expect(otherTabs.map((tab) => tab.title).sort()).toEqual(['local_person', 'local_plain'])
    expect((await w.invoke(plain.uiTabId, 'tabs.close', { sessionId: otherId, tabId: otherTabs.find((tab) => tab.title === 'local_person')!.id })).error?.code).toBe('policy_denied')
    await w.host.shutdown()
  })

  it('the owner closes the last tab of the bot\'s browser from a view at once; an agent\'s own close refuses it', async () => {
    const w = await window()
    const closeCommands = () => w.owner.sent.filter((item) => item.channel === 'browser:tab-command' && (item.payload as { kind: string }).kind === 'close')
      .map((item) => (item.payload as { localTabId: string }).localTabId)
    const gmail = await w.tab('local_gmail', HOME, true)
    const opened = await w.invoke(gmail.uiTabId, 'session.open', { uiTabId: gmail.uiTabId, threadId: HOME, runId: 'owner-bot' })
    const sessionId = (opened.result as { session: BrowserSessionRecord }).session.id
    const tabId = ((await w.invoke(gmail.uiTabId, 'tabs.list', { sessionId })).result as { tabs: Array<{ id: string }> }).tabs[0]!.id
    // The agent's own tool never closes a session's only tab.
    expect((await w.invoke(gmail.uiTabId, 'tabs.close', { sessionId, tabId })).error?.code).toBe('invalid_action')
    expect(closeCommands()).toEqual([])
    // The person's Close does, and the session ends with it.
    expect((await w.invoke(gmail.uiTabId, 'tabs.close', { sessionId, tabId, owner: true })).error).toBeUndefined()
    expect(closeCommands()).toEqual(['local_gmail'])
    await w.host.shutdown()
  })

  it('a tab its owner takes back leaves the bot: its session loses it, the bot cannot open it, and the daemon hears it', async () => {
    const w = await window()
    const tab = await w.tab('local_bot', HOME, true)
    const opened = await w.invoke(tab.uiTabId, 'session.open', { uiTabId: tab.uiTabId, threadId: HOME })
    const sessionId = (opened.result as { session: BrowserSessionRecord }).session.id
    await w.host.setBotTab(w.owner as never, 'local_bot', { blank: false, kept: true })
    expect(w.requests).toContainEqual(['browser.attachments.botTab', { uiTabId: tab.uiTabId, blank: false, kept: true }])
    expect((await w.invoke(tab.uiTabId, 'tabs.list', { sessionId })).error?.code).toBe('policy_denied')
    expect((await w.invoke(tab.uiTabId, 'session.open', { uiTabId: tab.uiTabId, threadId: HOME })).error?.code).toBe('policy_denied')
    // Shared with the bot again, it may open it.
    await w.host.setBotTab(w.owner as never, 'local_bot', { kept: false })
    expect((await w.invoke(tab.uiTabId, 'session.open', { uiTabId: tab.uiTabId, threadId: HOME })).error).toBeUndefined()
    // A tab of the owner's is no bot's to share: nothing is said.
    await w.tab('local_owner', OTHER)
    const said = w.requests.length
    await w.host.setBotTab(w.owner as never, 'local_owner', { kept: true })
    expect(w.requests).toHaveLength(said)
    await w.host.shutdown()
  })

  it('tells the daemon a bot tab\'s title and host once its page settles, never its address, and an owner tab\'s never', async () => {
    const w = await window()
    const pageReports = () => w.requests.filter(([method, params]) => method === 'browser.attachments.botTab' && (params as { page?: unknown }).page)
      .map(([, params]) => params as { uiTabId: string; page: unknown })
    const bot = await w.tab('local_bot', HOME, true)
    // Registered: its page as it is then.
    expect(pageReports()).toEqual([{ uiTabId: bot.uiTabId, page: { title: 'local_bot', site: '127.0.0.1' } }])
    // A page loading: several titles and a navigation in a burst go as one report, of where it settled.
    bot.guest.page.url = 'https://mail.example.com/inbox?u=me'
    for (const title of ['Loading', 'Loading.', 'Inbox']) {
      bot.guest.page.title = title
      bot.guest.emit('page-title-updated')
    }
    bot.guest.emit('did-navigate')
    await new Promise((resolve) => setTimeout(resolve, BOT_PAGE_SETTLE_MS + 100))
    expect(pageReports()).toEqual([
      { uiTabId: bot.uiTabId, page: { title: 'local_bot', site: '127.0.0.1' } },
      { uiTabId: bot.uiTabId, page: { title: 'Inbox', site: 'mail.example.com' } }
    ])
    expect(JSON.stringify(w.requests)).not.toContain('/inbox')
    // Nothing changed: nothing more is said.
    bot.guest.emit('page-title-updated')
    await new Promise((resolve) => setTimeout(resolve, BOT_PAGE_SETTLE_MS + 100))
    expect(pageReports()).toHaveLength(2)
    // The owner's own tab is no bot's: its pages are never told.
    const ownTab = await w.tab('local_owner', OTHER)
    ownTab.guest.emit('page-title-updated')
    await new Promise((resolve) => setTimeout(resolve, BOT_PAGE_SETTLE_MS + 100))
    expect(pageReports()).toHaveLength(2)
    await w.host.shutdown()
  })

  it('sends a bot tab\'s page reports one at a time, so the last one the daemon gets is the page now', async () => {
    let release!: () => void
    let held = true
    const w = await window({ botTab: () => (held ? new Promise<void>((resolve) => { release = resolve }) : Promise.resolve()) })
    const reports = () => w.requests.filter(([method, params]) => method === 'browser.attachments.botTab' && (params as { page?: unknown }).page)
      .map(([, params]) => (params as { page: { title: string } }).page.title)
    const bot = await w.tab('local_bot', HOME, true)
    // Its first report is on its way and not answered; the page changes twice meanwhile.
    expect(reports()).toEqual(['local_bot'])
    for (const title of ['Loading', 'Inbox']) {
      bot.guest.page.title = title
      bot.guest.emit('page-title-updated')
      await new Promise((resolve) => setTimeout(resolve, BOT_PAGE_SETTLE_MS + 50))
    }
    expect(reports()).toEqual(['local_bot'])
    held = false
    release()
    await vi.waitFor(() => expect(reports()).toEqual(['local_bot', 'Inbox']))
    await w.host.shutdown()
  })

  it('a reloaded window registers a tab its owner had taken back as theirs at once, before it reports the tab\'s state', async () => {
    const w = await window()
    const tab = await w.tab('local_bot', HOME, true, true, true)
    expect((await w.invoke(tab.uiTabId, 'session.open', { uiTabId: tab.uiTabId, threadId: HOME })).error).toMatchObject({ code: 'policy_denied', message: expect.stringContaining('took this tab back') })
    // Not taken back, the bot opens it as before.
    const free = await w.tab('local_free', HOME, true, true)
    expect((await w.invoke(free.uiTabId, 'session.open', { uiTabId: free.uiTabId, threadId: HOME })).error).toBeUndefined()
    await w.host.shutdown()
  })

  it('refuses keeping it in every thread or moving it to another thread', async () => {
    const w = await window()
    await w.tab('local_bot', HOME, true)
    expect(() => w.host.setTabOwner(w.owner as never, 'local_bot', null)).toThrow('home thread')
    expect(() => w.host.setTabOwner(w.owner as never, 'local_bot', OTHER)).toThrow('home thread')
    await expect(w.host.selectTab(w.owner as never, 'local_bot', OTHER)).rejects.toThrow('home thread')
    expect(w.requests.filter(([method]) => method === 'browser.attachments.owner')).toEqual([])
    await w.host.shutdown()
  })

  it('never opens it for another thread\'s agent, and never gives the bot a tab of the owner', async () => {
    const w = await window()
    const bot = await w.tab('local_bot', HOME, true)
    const shared = await w.tab('local_shared')
    const ownerTab = await w.tab('local_owner', OTHER)
    expect((await w.invoke(bot.uiTabId, 'session.open', { uiTabId: bot.uiTabId, threadId: OTHER })).error?.code).toBe('policy_denied')
    expect((await w.invoke(shared.uiTabId, 'session.open', { uiTabId: shared.uiTabId, threadId: HOME })).error?.code).toBe('policy_denied')
    expect((await w.invoke(ownerTab.uiTabId, 'session.open', { uiTabId: ownerTab.uiTabId, threadId: HOME })).error?.code).toBe('policy_denied')
    // The bot's agent sees only its own tab, not the one kept in every thread.
    const opened = await w.invoke(bot.uiTabId, 'session.open', { uiTabId: bot.uiTabId, threadId: HOME })
    expect(opened.error).toBeUndefined()
    const sessionId = (opened.result as { session: BrowserSessionRecord }).session.id
    const listed = (await w.invoke(bot.uiTabId, 'tabs.list', { sessionId })).result as { tabs: Array<{ title: string }> }
    expect(listed.tabs.map((item) => item.title)).toEqual(['local_bot'])
    await w.host.shutdown()
  })
})

describe('the daemon keeps a bot\'s tab bound to its home thread', () => {
  function service() {
    const root = makeBrowserCommandTempRoot()
    ownedRoots.push(root)
    const artifacts = new BrowserArtifactService({ profileId: PROFILE, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts') })
    const browser = new MmsBrowserService({ profileId: PROFILE, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts'), artifacts,
      installationBrowserRoot: join(root, 'browser-binaries'), threadExists: () => true })
    const owner = { connectionId: 'conn_1', profileId: PROFILE, profileEpoch: 1 }
    const registered: Array<{ registrationId: string; registrationEpoch: number }> = []
    const register = (uiTabId: string, threadId?: string, botHomeThreadId?: string) => {
      const result = browser.registerAttachment({ registrationId: randomUUID(), registrationEpoch: 1,
        closureToken: randomBytes(32).toString('base64url'), uiTabId, ...(threadId ? { threadId } : {}), ...(botHomeThreadId ? { botHomeThreadId } : {}) }, owner)
      registered.push(result)
      return result
    }
    const dispose = async () => {
      for (const registration of registered) browser.unregisterAttachment(registration, owner)
      await browser.dispose(); await artifacts.dispose()
    }
    return { browser, owner, register, dispose }
  }

  it('refuses a registration whose thread is not the bot\'s home', async () => {
    const s = service()
    expect(() => s.register('bot_tab', OTHER, HOME)).toThrow('home thread')
    expect(() => s.register('bot_tab', undefined, HOME)).toThrow('home thread')
    s.register('bot_tab', HOME, HOME)
    expect(() => s.browser.setAttachmentOwner({ uiTabId: 'bot_tab' }, s.owner)).toThrow('home thread')
    expect(() => s.browser.setAttachmentOwner({ uiTabId: 'bot_tab', threadId: OTHER }, s.owner)).toThrow('home thread')
    await s.dispose()
  })

  it('gives the bot only its own tab and never lends it, nor the owner\'s free tab to the bot', async () => {
    const s = service()
    s.register('shared_tab')
    expect(s.browser.selectedTarget(HOME)).toEqual({ backend: 'electron-attached', uiTabId: 'shared_tab' })
    s.register('bot_tab', HOME, HOME)
    // Once the thread is known as a bot's, a borrowed owner tab is dropped for its own.
    expect(s.browser.selectedTarget(HOME)).toEqual({ backend: 'electron-attached', uiTabId: 'bot_tab' })
    expect(s.browser.selectedTarget(OTHER)).toEqual({ backend: 'electron-attached', uiTabId: 'shared_tab' })
    expect(() => s.browser.selectAttachment({ uiTabId: 'bot_tab', threadId: OTHER }, s.owner)).toThrow()
    const execution = { profileId: PROFILE, threadId: OTHER, source: 'agent' } as never
    expect(() => s.browser.resolveTarget({ execution, target: { backend: 'electron-attached', uiTabId: 'bot_tab' } } as never)).toThrow('belongs to a bot')
    await s.dispose()
  })

  it('never lends the owner\'s free tab to a thread the profile names a bot home', async () => {
    const root = makeBrowserCommandTempRoot()
    ownedRoots.push(root)
    const artifacts = new BrowserArtifactService({ profileId: PROFILE, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts') })
    const browser = new MmsBrowserService({ profileId: PROFILE, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts'), artifacts,
      installationBrowserRoot: join(root, 'browser-binaries'), threadExists: () => true, isBotHomeThread: (threadId) => threadId === HOME })
    const owner = { connectionId: 'conn_1', profileId: PROFILE, profileEpoch: 1 }
    const shared = browser.registerAttachment({ registrationId: randomUUID(), registrationEpoch: 1, closureToken: randomBytes(32).toString('base64url'), uiTabId: 'shared_tab' }, owner)
    expect(browser.selectedTarget(HOME)).toBeUndefined()
    const execution = { profileId: PROFILE, threadId: HOME, source: 'agent' } as never
    expect(() => browser.resolveTarget({ execution, target: { backend: 'electron-attached', uiTabId: 'shared_tab' } } as never)).toThrow('only its own')
    browser.unregisterAttachment(shared, owner)
    await browser.dispose(); await artifacts.dispose()
  })
})

describe('the profile knows a bot\'s home thread', () => {
  it('names a thread a bot\'s home once set, and no other', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mousse-bot-home-'))
    roots.push(home)
    const store = new BotStore({ profileHome: home })
    try {
      store.ensureRegistry('bot_a')
      expect(store.isHomeThread(HOME)).toBe(false)
      store.setHomeThread('bot_a', HOME)
      expect(store.isHomeThread(HOME)).toBe(true)
      expect(store.isHomeThread(OTHER)).toBe(false)
    } finally { store.close() }
  })
})

describe('purging a deleted bot\'s browser data', () => {
  it('clears the session now and removes its folder at the next start; refuses any other partition', async () => {
    const userData = await mkdtemp(join(tmpdir(), 'mousse-bot-purge-'))
    roots.push(userData)
    const dir = join(userData, 'Partitions', BOT_PARTITION.slice('persist:'.length))
    const keep = join(userData, 'Partitions', `mousse-profile-${PROFILE}`)
    await mkdir(dir, { recursive: true }); await mkdir(keep, { recursive: true })
    await writeFile(join(dir, 'Cookies'), 'x')
    const cleared: string[] = []
    const deps = { userDataPath: userData, fromPartition: (partition: string) => ({
      clearStorageData: async () => { cleared.push(`storage:${partition}`) }, clearCache: async () => { cleared.push(`cache:${partition}`) } }) }
    await expect(purgeBotBrowserPartition(deps as never, PROFILE, `persist:mousse-profile-${PROFILE}`)).rejects.toThrow('Not a bot')
    await expect(purgeBotBrowserPartition(deps as never, PROFILE, `persist:mousse-profile-${PROFILE}-bot-${HOME}/../..`)).rejects.toThrow('Not a bot')
    await expect(purgeBotBrowserPartition(deps as never, OTHER, BOT_PARTITION)).rejects.toThrow('Not a bot')
    await purgeBotBrowserPartition(deps as never, PROFILE, BOT_PARTITION)
    expect(cleared).toEqual([`storage:${BOT_PARTITION}`, `cache:${BOT_PARTITION}`])
    expect(existsSync(dir)).toBe(true)
    expect(await drainBotPartitionPurges(userData)).toEqual([BOT_PARTITION])
    expect(existsSync(dir)).toBe(false)
    expect(existsSync(keep)).toBe(true)
    expect(await readdir(userData)).toEqual(['Partitions'])
    expect(await drainBotPartitionPurges(userData)).toEqual([])
  })
})

describe('main types a saved password only in a bot\'s own tab', () => {
  it('refuses a secret fill in a tab of the owner\'s, and never echoes the password', async () => {
    const w = await (async () => {
      const artifactRoot = await mkdtemp(join(tmpdir(), 'mousse-bot-secret-'))
      roots.push(artifactRoot)
      const binding = { profileId: PROFILE, epoch: 7 }
      const registrations = new Map<string, { registrationId: string; registrationEpoch: number; uiTabId: string; closureToken: string }>()
      const botGuests = new Set<unknown>()
      const host = new AttachedBrowserHost({
        binding: () => binding,
        request: async (_sender, method, raw) => {
          const params = raw as { registrationId: string; registrationEpoch: number; uiTabId: string; closureToken: string }
          if (method === 'browser.attachments.register') { registrations.set(params.uiTabId, params); return { ...params, profileId: binding.profileId, profileEpoch: binding.epoch, artifactRoot } }
          return { ok: true }
        }
      }, { botHomeThreadOf: (guest) => (botGuests.has(guest) ? HOME : undefined) })
      const page = (title: string) => ({ url: 'http://127.0.0.1/page', title, nameValue: '', result: '', posts: 0, cookie: '', destroyed: false, loaderId: title, frameId: title })
      const owner = new Contents(60, null, page('owner'))
      let nextId = 61
      const tab = async (localTabId: string, threadId: string, bot: boolean) => {
        const guest = new Contents(nextId++, owner, page(localTabId))
        if (bot) botGuests.add(guest)
        host.observeGuest(owner as never, guest as never)
        return (await host.registerTab(owner as never, { localTabId, webContentsId: guest.id, threadId })).uiTabId
      }
      const invoke = (uiTabId: string, method: BrowserWorkerRequest['method'], params: Record<string, unknown>) => host.handleCommand(owner as never, {
        commandId: `command_${randomUUID()}`, ...registrations.get(uiTabId)!, profileId: binding.profileId, profileEpoch: binding.epoch,
        request: { version: 1, id: `request_${randomUUID()}`, profileId: binding.profileId, method, params } as BrowserWorkerRequest
      } satisfies AttachedBrowserCommand, new AbortController().signal)
      return { host, tab, invoke }
    })()
    const password = 'hunter2-private-0123456789'
    const fill = async (uiTabId: string, threadId: string) => {
      const opened = await w.invoke(uiTabId, 'session.open', { uiTabId, threadId })
      const session = (opened.result as { session: BrowserSessionRecord & { controlLeaseId: string } }).session
      const observed = (await w.invoke(uiTabId, 'observe', { sessionId: session.id })).result as { tabId: string; observationId: string; generation: number }
      return w.invoke(uiTabId, 'act', { requestId: 'req_secret', sessionId: session.id, tabId: observed.tabId, generation: observed.generation, observationId: observed.observationId,
        controlLeaseId: session.controlLeaseId, timeoutMs: 1_000,
        action: { type: 'fill', target: { kind: 'ref', ref: 'el_1' }, text: password, secret: 'SITE_PASSWORD', signInOrigin: 'http://127.0.0.1' } })
    }
    const ownerTab = await w.tab('local_owner_tab', OTHER, false)
    const refused = await fill(ownerTab, OTHER)
    expect(refused.error).toMatchObject({ code: 'policy_denied', message: expect.stringMatching(/only in a bot's own browser/) })
    expect(JSON.stringify(refused)).not.toContain(password)
    const botTab = await w.tab('local_bot_tab', HOME, true)
    const allowed = await fill(botTab, HOME)
    // Past the guard: whatever the page answers, it is not the refusal, and the password never comes back.
    expect(allowed.error?.message ?? '').not.toMatch(/only in a bot's own browser/)
    expect(JSON.stringify(allowed)).not.toContain(password)
    await w.host.shutdown()
  })
})

describe('the daemon\'s side of a bot\'s in-app tabs', () => {
  function service(root = makeBrowserCommandTempRoot(), clock = { now: 1_000 }) {
    ownedRoots.push(root)
    const artifacts = new BrowserArtifactService({ profileId: PROFILE, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts') })
    const browser = new MmsBrowserService({ profileId: PROFILE, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts'), artifacts,
      installationBrowserRoot: join(root, 'browser-binaries'), threadExists: () => true, isBotHomeThread: (threadId) => threadId === HOME,
      tabWait: { now: () => clock.now, sleep: async () => { await new Promise((resolve) => setTimeout(resolve, 1)) }, timeoutMs: 60_000, pollMs: 1 } })
    const owner = { connectionId: 'conn_1', profileId: PROFILE, profileEpoch: 1 }
    const registered: Array<{ registrationId: string; registrationEpoch: number }> = []
    const register = (uiTabId: string, threadId?: string, botHomeThreadId?: string) => {
      registered.push(browser.registerAttachment({ registrationId: randomUUID(), registrationEpoch: 1,
        closureToken: randomBytes(32).toString('base64url'), uiTabId, ...(threadId ? { threadId } : {}), ...(botHomeThreadId ? { botHomeThreadId } : {}) }, owner))
    }
    const dispose = async () => {
      for (const registration of registered) browser.unregisterAttachment(registration, owner)
      await browser.dispose(); await artifacts.dispose()
    }
    return { root, clock, browser, owner, register, dispose }
  }

  it('knows which of a bot\'s tabs is in front, which shows no page and which its owner took back', async () => {
    const s = service()
    s.register('bot_a', HOME, HOME)
    s.register('bot_b', HOME, HOME)
    s.register('owner_tab', OTHER)
    expect(s.browser.botTabStates(HOME)).toEqual([
      { uiTabId: 'bot_a', front: false, blank: false, kept: false },
      { uiTabId: 'bot_b', front: false, blank: false, kept: false }
    ])
    s.browser.selectAttachment({ uiTabId: 'bot_b', threadId: HOME }, s.owner)
    s.browser.setBotTab({ uiTabId: 'bot_a', blank: true }, s.owner)
    s.browser.setBotTab({ uiTabId: 'bot_b', kept: true }, s.owner)
    expect(s.browser.botTabStates(HOME)).toEqual([
      { uiTabId: 'bot_a', front: false, blank: true, kept: false },
      { uiTabId: 'bot_b', front: true, blank: false, kept: true }
    ])
    // Only a bot's tab is shared with it; another connection never says.
    expect(() => s.browser.setBotTab({ uiTabId: 'owner_tab', kept: true }, s.owner)).toThrow(/bot/)
    expect(() => s.browser.setBotTab({ uiTabId: 'bot_a', kept: true }, { ...s.owner, connectionId: 'conn_2' })).toThrow(/another GUI connection/)
    await s.dispose()
  })

  it('knows a window is on screen only while it keeps asking for tab requests', async () => {
    const s = service()
    expect(s.browser.windowPresent()).toBe(false)
    s.browser.tabRequestState({ visible: false })
    expect(s.browser.windowPresent()).toBe(false)
    s.browser.tabRequestState({ visible: true })
    expect(s.browser.windowPresent()).toBe(true)
    s.clock.now += 5_000
    expect(s.browser.windowPresent()).toBe(false)
    await s.dispose()
  })

  it('knows a window is alive while its main process says so, shown or not, until it goes or its connection closes', async () => {
    const s = service()
    // The window is hidden (the renderer reports nothing on screen), but the main process says it is alive.
    s.browser.tabRequestState({ visible: false })
    s.browser.windowPresence('conn_1', true)
    expect(s.browser.windowPresent()).toBe(true)
    // Beats keep it alive well past the renderer's on-screen window.
    for (let beat = 0; beat < 10; beat += 1) { s.clock.now += 1_000; s.browser.windowPresence('conn_1', true) }
    expect(s.browser.windowPresent()).toBe(true)
    // A window that stops beating (its main process hung or gone) stops counting.
    s.clock.now += 5_000
    expect(s.browser.windowPresent()).toBe(false)
    s.browser.windowPresence('conn_1', true)
    s.browser.windowPresence('conn_2', true)
    s.browser.windowPresence('conn_1', false)
    expect(s.browser.windowPresent()).toBe(true)
    s.browser.revokeConnection('conn_2')
    expect(s.browser.windowPresent()).toBe(false)
    await s.dispose()
  })

  it('asks the window for a tab in the bot\'s partition, and gives the run the bot tab that registers', async () => {
    const s = service()
    s.register('owner_tab', OTHER)
    const waiting = s.browser.waitForBotTab(HOME, 'run_1', () => s.browser.botTabs(HOME)[0])
    await vi.waitFor(() => expect(s.browser.tabRequestState().tabRequests).toEqual([{ requestId: expect.any(String), threadId: HOME, bot: true, registeredTabs: 0 }]))
    s.register('bot_tab', HOME, HOME)
    await expect(waiting).resolves.toBe('bot_tab')
    expect(s.browser.tabRequestState().tabRequests).toEqual([])
    await s.dispose()
  })

  it('keeps a deleted bot\'s partition to erase across a restart until the window says it is gone', async () => {
    const s = service()
    s.browser.queueBotPurge(HOME)
    s.browser.queueBotPurge(HOME)
    expect(s.browser.tabRequestState().botPurges).toEqual([BOT_PARTITION])
    await s.dispose()
    const again = service(s.root)
    expect(again.browser.tabRequestState().botPurges).toEqual([BOT_PARTITION])
    expect(again.browser.botPurged(`persist:mousse-profile-${PROFILE}`)).toBe(false)
    expect(again.browser.botPurged(BOT_PARTITION)).toBe(true)
    expect(again.browser.tabRequestState().botPurges).toBeUndefined()
    await again.dispose()
  })

  it('a deleted bot\'s partition that could not be saved is refused, and saved on the next try', async () => {
    const s = service()
    const { chmodSync } = await import('node:fs')
    chmodSync(s.root, 0o500)
    try { expect(() => s.browser.queueBotPurge(HOME)).toThrow() } finally { chmodSync(s.root, 0o700) }
    expect(s.browser.tabRequestState().botPurges).toBeUndefined()
    s.browser.queueBotPurge(HOME)
    await s.dispose()
    const again = service(s.root)
    expect(again.browser.tabRequestState().botPurges).toEqual([BOT_PARTITION])
    await again.dispose()
  })
})
