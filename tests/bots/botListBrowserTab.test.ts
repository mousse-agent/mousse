/**
 * A bot's entry in the bots list names its open browser tab (`BotSummary.browser`), for the phone: the page's title and
 * its host alone, while a tab is open, and nothing once it closes. The in-app tab's page comes from the window's report
 * (`browser.attachments.botTab` `page`, kept on the daemon's tab registration); the browser without a window's from the
 * calls of the run that has it open. A change sends the list again once the tab settles, only when the entry changed.
 *
 * `asks` is not sent yet: no test here sets it.
 */
import { EventEmitter } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MmsBrowserService } from '../../src/mms/browser/MmsBrowserService'
import { BrowserArtifactService } from '../../src/mms/browser/BrowserArtifactService'
import { BotTabs, type BotTabsBrowser } from '../../src/mms/bots/browser/BotTabs'
import { botsFeedSource } from '../../src/mms/bridge/remote/BotStreamSources'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { BrowserAutomationTool, BrowserToolContext, BrowserToolResult } from '../../src/shared/browser/automation'
import { botTabPage } from '../../src/shared/browser/host'
import type { BotReachPort } from '../../src/mms/protocol/botReachPort'
import { makeBrowserCommandTempRoot, removeBrowserCommandTempRoot } from '../fixtures/agent-platform/browser-command-transport/ownedTemp'
import { botFixture, createBot, type BotFixture } from './botFixture'

const PROFILE = '22222222-2222-4222-8222-222222222222'
const HOME = '33333333-3333-4333-8333-333333333333'
const SETTLE_MS = 20
const settle = () => new Promise((resolve) => setTimeout(resolve, SETTLE_MS * 4))

describe('the page a bot tab report names', () => {
  // Host alone, never the address; a title that is only the address names nothing.
  it.each([
    ['https://mail.example.com:8443/inbox?u=me#top', 'Inbox (3)', { title: 'Inbox (3)', site: 'mail.example.com' }],
    ['about:blank', '', { title: '', site: '' }],
    ['about:blank', 'about:blank', { title: '', site: '' }],
    ['https://example.com/private/path?token=x', 'https://example.com/private/path?token=x', { title: '', site: 'example.com' }],
    ['https://example.com/private/path', 'example.com/private/path', { title: '', site: 'example.com' }],
    ['https://example.com/', 'Note: example', { title: 'Note: example', site: 'example.com' }],
    ['not an address', 'Page', { title: 'Page', site: '' }],
    ['https://example.com/', 'x'.repeat(500), { title: 'x'.repeat(200), site: 'example.com' }]
  ])('%s titled %j', (url, title, page) => {
    expect(botTabPage(url, title)).toEqual(page)
  })
})

describe('a bot\'s in-app tab in its list entry', () => {
  let f: BotFixture
  let botId: string
  let root: string
  let browser: MmsBrowserService
  let artifacts: BrowserArtifactService
  let tabs: BotTabs
  const owner = { connectionId: 'conn_1', profileId: PROFILE, profileEpoch: 1 }
  const changed: unknown[] = []
  const registered: Array<{ registrationId: string; registrationEpoch: number }> = []

  beforeEach(async () => {
    root = makeBrowserCommandTempRoot()
    artifacts = new BrowserArtifactService({ profileId: PROFILE, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts') })
    browser = new MmsBrowserService({ profileId: PROFILE, profileRoot: root, workerArtifactRoot: join(root, 'browser', 'worker-artifacts'), artifacts,
      installationBrowserRoot: join(root, 'browser-binaries'), threadExists: () => true, isBotHomeThread: (threadId) => threadId === HOME })
    tabs = new BotTabs({ profileId: PROFILE, browser: () => browser as unknown as BotTabsBrowser, homeThread: () => HOME,
      botOfHomeThread: (threadId) => (threadId === HOME ? botId : undefined), listedSettleMs: SETTLE_MS })
    f = botFixture({ browser: tabs })
    await f.bots.reconcileOnStartup()
    ;({ botId } = await createBot(f))
    tabs.setChanged((id) => f.bots.browserTabChanged(id))
    changed.length = 0
    f.bots.events.on('changed', (event) => changed.push(event))
  })
  afterEach(async () => {
    for (const registration of registered.splice(0)) browser.unregisterAttachment(registration, owner)
    await tabs.dispose()
    await browser.dispose()
    await artifacts.dispose()
    f.close()
    removeBrowserCommandTempRoot(root)
  })

  const entry = (): BotSummary => f.bots.service.list().bots.find((bot) => bot.id === botId)!
  const register = (uiTabId: string) => {
    const registration = browser.registerAttachment({ registrationId: randomUUID(), registrationEpoch: 1,
      closureToken: randomBytes(32).toString('base64url'), uiTabId, threadId: HOME, botHomeThreadId: HOME }, owner)
    registered.push(registration)
    return registration
  }
  // What a phone's bots feed carries of the bot.
  const phoneRow = () => {
    const reach = { isPhone: () => true, level: () => 'use', canReach: () => true, everyone: () => true, hiddenFor: () => undefined } as unknown as BotReachPort
    const feed = botsFeedSource({ personalBots: f.bots, botReach: reach, orchestrator: new EventEmitter() }, 'nod_phone').snapshot() as { bots: BotSummary[] }
    return feed.bots.find((bot) => bot.id === botId)!
  }

  it('appears when the tab opens, names its page by title and host, reaches the phone, and goes when the tab closes', async () => {
    expect(entry().browser).toBeUndefined()
    expect(phoneRow().browser).toBeUndefined()

    const registration = register('tab_bot')
    await settle()
    // Open before its window said its page: a tab with nothing named yet.
    expect(entry().browser).toEqual({ title: '', site: '' })
    expect(changed).toContainEqual({ botId })

    browser.setBotTab({ uiTabId: 'tab_bot', page: botTabPage('https://mail.example.com/inbox?u=me', 'Inbox') }, owner)
    await settle()
    expect(entry().browser).toEqual({ title: 'Inbox', site: 'mail.example.com' })
    expect(phoneRow().browser).toEqual({ title: 'Inbox', site: 'mail.example.com' })
    expect(JSON.stringify(phoneRow())).not.toContain('/inbox')
    expect(entry().browser).not.toHaveProperty('asks')

    changed.length = 0
    browser.unregisterAttachment(registration, owner)
    registered.splice(registered.indexOf(registration), 1)
    await settle()
    expect(entry().browser).toBeUndefined()
    expect(phoneRow().browser).toBeUndefined()
    expect(changed).toEqual([{ botId }])
  })

  it('names the tab in front when the bot has several', async () => {
    register('tab_a')
    register('tab_b')
    browser.setBotTab({ uiTabId: 'tab_a', page: { title: 'Docs', site: 'docs.example.com' } }, owner)
    browser.setBotTab({ uiTabId: 'tab_b', page: { title: 'Shop', site: 'shop.example.com' } }, owner)
    browser.selectAttachment({ uiTabId: 'tab_a', threadId: HOME }, owner)
    await settle()
    expect(entry().browser).toEqual({ title: 'Docs', site: 'docs.example.com' })
    browser.selectAttachment({ uiTabId: 'tab_b', threadId: HOME }, owner)
    await settle()
    expect(entry().browser).toEqual({ title: 'Shop', site: 'shop.example.com' })
  })

  it('names no tab its owner took back from the bot, and names it again once shared back', async () => {
    register('tab_bot')
    browser.setBotTab({ uiTabId: 'tab_bot', page: { title: 'Bank', site: 'bank.example.com' } }, owner)
    await settle()
    expect(entry().browser).toEqual({ title: 'Bank', site: 'bank.example.com' })
    changed.length = 0
    browser.setBotTab({ uiTabId: 'tab_bot', kept: true }, owner)
    await settle()
    expect(entry().browser).toBeUndefined()
    expect(changed).toEqual([{ botId }])
    browser.setBotTab({ uiTabId: 'tab_bot', kept: false }, owner)
    await settle()
    expect(entry().browser).toEqual({ title: 'Bank', site: 'bank.example.com' })
  })

  it('sends the list once for a burst of title changes, and not at all for a report that changes nothing', async () => {
    register('tab_bot')
    await settle()
    changed.length = 0
    for (const title of ['Loading', 'Loading.', 'Loading..', 'Inbox']) browser.setBotTab({ uiTabId: 'tab_bot', page: { title, site: 'mail.example.com' } }, owner)
    await settle()
    expect(changed).toEqual([{ botId }])
    expect(entry().browser).toEqual({ title: 'Inbox', site: 'mail.example.com' })
    browser.setBotTab({ uiTabId: 'tab_bot', page: { title: 'Inbox', site: 'mail.example.com' } }, owner)
    await settle()
    expect(changed).toEqual([{ botId }])
  })

  it('reads the entry again when the owner hands the bot\'s tab back (Resume agent), and not for another thread\'s', async () => {
    browser.threadBrowserChanged('44444444-4444-4444-8444-444444444444')
    await settle()
    expect(changed).toEqual([])
    browser.threadBrowserChanged(HOME)
    await settle()
    expect(changed).toEqual([{ botId }])
  })

  it('finds the bot of a home thread in its store, never a deleted one', () => {
    const home = f.store.registry(botId)!.homeThreadId!
    expect(f.store.botOfHomeThread(home)).toBe(botId)
    expect(f.store.botOfHomeThread('thread_other')).toBeUndefined()
  })
})

describe('a bot\'s browser without a window in its list entry', () => {
  function headless() {
    let serial = 0
    const live = new Set<string>()
    const pages: Record<string, { url: string; title: string }> = {}
    const fake = {
      windowPresent: () => false,
      botTabs: () => [],
      botTabStates: () => [],
      dispatch: async (context: BrowserToolContext, name: BrowserAutomationTool, args?: Record<string, unknown>): Promise<BrowserToolResult> => {
        const sessionId = name === 'browser_open' ? `session_${++serial}` : String(args?.sessionId)
        if (name === 'browser_open') {
          live.add(sessionId)
          pages[sessionId] = { url: String(args?.url), title: '' }
        }
        // The browser closes its only tab, as the worker does: the session stays open, with no tab.
        if (name === 'browser_tabs' && args?.operation === 'close') {
          delete pages[sessionId]
          return { ok: true, value: {} }
        }
        if (name === 'browser_act') pages[sessionId] = { url: 'https://shop.example.com/cart?id=42', title: 'Your cart' }
        const page = pages[sessionId]!
        const observation = { sessionId, tabId: 'tab_1', url: page.url, title: page.title, warnings: [] } as never
        // An action's page comes back in its result, as the session manager answers it.
        if (name === 'browser_act') return { ok: true, value: { action: { requestId: 'act', outcome: 'succeeded', dispatched: true, artifactIds: [], observation } as never } }
        return { ok: true, value: { ...(name === 'browser_open' ? { session: { id: sessionId } as never } : {}), observation } }
      },
      sessions: {
        listThreadSessions: () => [...live].map((id) => ({ id, backend: 'managed-chromium', lifecycle: 'ready' })),
        close: async (_context: BrowserToolContext, sessionId: string) => { live.delete(sessionId); return {} }
      },
      artifacts: {},
      views: {}
    } as unknown as BotTabsBrowser
    const said: string[] = []
    const tabs = new BotTabs({ profileId: PROFILE, browser: () => fake, homeThread: () => HOME, listedSettleMs: SETTLE_MS })
    tabs.setSetup({ status: async () => ({ availability: 'ready' }) as never, install: async () => ({}) })
    tabs.setChanged((botId) => { said.push(botId) })
    const turn = tabs.turn({ botId: 'bot_1', activationId: 'act_1', lane: 'work', homeThreadId: HOME, runId: 'run_1', signal: new AbortController().signal })!
    const context: BrowserToolContext = { execution: turn.binding.execution, policy: turn.binding.policy }
    return { tabs, said, call: (name: BrowserAutomationTool, args: Record<string, unknown>) => turn.runtime.dispatch(context, name, args) }
  }

  it('names the page the run\'s open session shows, by host alone, and nothing once the run ends', async () => {
    const h = headless()
    expect(h.tabs.listed('bot_1')).toBeUndefined()
    await h.call('browser_open', { url: 'https://news.example.org/today?ref=bot' })
    await settle()
    expect(h.tabs.listed('bot_1')).toEqual({ title: '', site: 'news.example.org' })
    await h.call('browser_act', { sessionId: 'session_1', action: { type: 'click' } })
    await settle()
    expect(h.tabs.listed('bot_1')).toEqual({ title: 'Your cart', site: 'shop.example.com' })
    expect(h.said).toEqual(['bot_1', 'bot_1'])
    h.tabs.activationEnded({ botId: 'bot_1', activationId: 'act_1' })
    await settle()
    expect(h.tabs.listed('bot_1')).toBeUndefined()
    expect(h.said).toEqual(['bot_1', 'bot_1', 'bot_1'])
  })

  it('names nothing once the run closes the tab it named, while its session stays open', async () => {
    const h = headless()
    await h.call('browser_open', { url: 'https://news.example.org/today' })
    await settle()
    expect(h.tabs.listed('bot_1')).toEqual({ title: '', site: 'news.example.org' })
    await h.call('browser_tabs', { sessionId: 'session_1', operation: 'close', tabId: 'tab_1' })
    await settle()
    expect(h.tabs.listed('bot_1')).toBeUndefined()
    expect(h.said).toEqual(['bot_1', 'bot_1'])
  })
})
