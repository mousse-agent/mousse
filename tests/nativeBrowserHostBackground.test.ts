/**
 * The desktop browser host's background side, with a fake tab registry: a thread's site data is erased only once its
 * delete is final (a thread still being deleted, which an undo may bring back, only has its tabs closed); a tab opened
 * in a partition drops a removal of its folder still queued; and where the keyboard went after an input is answered
 * only with the page version it was read on; the panel opens nothing before an erase still waiting for its browser ran;
 * and the service is told who opened each tab and, once a page, that a person used it.
 */
import { describe, expect, it, vi } from 'vitest'
import { NativeBrowserHost, threadLookupRefusal } from '../src/main/browser/NativeBrowserHost'
import { parseBrowserHostDownstreamMessage } from '../src/shared/browserHostTransport'
import { browserPartition, type BrowserOwner, type NativeTabEvents } from '../src/main/browser/NativeTabs'
import type { BrowserThreadFacts } from '../src/shared/nativeBrowser'

const PROFILE = 'profile-a'
const context = { profileId: PROFILE, requestId: 'br_test_1234', signal: new AbortController().signal }

function setup(answer: BrowserThreadFacts | null | 'deleting') {
  const tabs = new Map<string, BrowserOwner>()
  const closedThreads: string[] = []
  const erased: string[] = []
  const kept: string[] = []
  const letGo: string[] = []
  const went: string[] = []
  const keys: string[] = []
  let next = 0
  const page = { version: 1, onFocus: () => {} }
  const openers = new Map<string, string>()
  const onScreen = new Set<string>()
  let events!: NativeTabEvents
  const fakeTabs = {
    open: (owner: BrowserOwner) => { const id = `tab-${++next}`; tabs.set(id, owner); return id },
    info: (id: string) => ({ id, url: '', title: '', loading: false, canGoBack: false, canGoForward: false }),
    ownerOf: (id: string) => tabs.get(id),
    documentVersion: () => page.version,
    pageCount: () => 1,
    pendingUrl: () => undefined,
    input: async () => page.version,
    focus: async () => { page.onFocus(); return { kind: 'text', generation: page.version * 2 ** 20 + 1 } },
    owners: () => [...tabs].map(([id, owner]) => ({ id, owner, ...(openers.has(id) ? { openerId: openers.get(id) } : {}) })),
    list: ({ threadId }: { threadId: string }) => [...tabs].filter(([, owner]) => owner.threadId === threadId).map(([id]) => ({ id })),
    threadsWithTabs: () => [...new Set([...tabs.values()].map((owner) => owner.threadId))],
    closeThread: ({ threadId }: { threadId: string }) => {
      closedThreads.push(threadId)
      for (const [id, owner] of tabs) if (owner.threadId === threadId) tabs.delete(id)
    },
    closeWhere: (matches: (owner: BrowserOwner) => boolean) => {
      let count = 0
      for (const [id, owner] of tabs) if (matches(owner)) {
        closedThreads.push(owner.threadId)
        tabs.delete(id)
        count++
      }
      return count
    },
    close: (id: string) => { tabs.delete(id) },
    dispose: () => undefined,
    setLocked: () => undefined,
    isLocked: () => false,
    onScreen: (id: string) => onScreen.has(id),
    mountOf: (id: string) => ({ kind: onScreen.has(id) ? 'panel' : 'hidden' }),
    letGo: async (id: string) => { letGo.push(id) },
    navigate: async (id: string, url: string) => went.push(`${id} ${url}`) > 0,
    go: async (id: string, action: string) => went.push(`${id} ${action}`) > 0,
    giveKeys: (id: string) => { keys.push(id) },
    downloads: () => undefined
  }
  const window = { isDestroyed: () => false, webContents: { id: 1 } }
  const host = new NativeBrowserHost({
    window: () => window as never,
    profileOf: () => PROFILE,
    thread: async () => answer,
    createTabs: (given) => { events = given; return fakeTabs as never },
    erasePartition: async (partition) => { erased.push(partition); return true },
    keepPartition: (partition) => { kept.push(partition) }
  })
  /** A page's own new tab, as the registry announces it. */
  const popup = (openerId: string, id: string) => {
    tabs.set(id, tabs.get(openerId)!)
    openers.set(id, openerId)
    events.popup!(openerId, id, { background: true })
  }
  return { host, tabs, closedThreads, erased, kept, page, letGo, went, keys, onScreen, popup, events: () => events, mayOpenPage: (id: string) => events.mayOpenPage!(id) }
}

describe('a thread the service no longer lists', () => {
  it('maps the refusal: gone for good, still being deleted, or no answer', () => {
    expect(threadLookupRefusal({ code: 'thread_not_found', details: { threadId: 't' } })).toBeNull()
    expect(threadLookupRefusal({ code: 'thread_not_found', details: { threadId: 't', deleting: true } })).toBe('deleting')
    expect(threadLookupRefusal({ code: 'not_connected' })).toBeUndefined()
    expect(threadLookupRefusal(null)).toBeUndefined()
  })

  it('still being deleted: its tabs close and its site data stays until the delete is final', async () => {
    const { host, tabs, closedThreads, erased } = setup('deleting')
    host.background.openTab({ threadId: 't-1', session: { kind: 'thread' }, openedBy: 'agent' }, context)
    host.threadRemoved(PROFILE, 't-1')
    await vi.waitFor(() => expect(closedThreads).toEqual(['t-1']))
    expect(tabs.size).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(erased).toEqual([])
    host.dispose()
  })

  it('gone for good: its tabs close and its site data is erased', async () => {
    const { host, tabs, erased } = setup(null)
    host.background.openTab({ threadId: 't-1', session: { kind: 'thread' }, openedBy: 'agent' }, context)
    host.threadRemoved(PROFILE, 't-1')
    await vi.waitFor(() => expect(erased).toEqual([browserPartition(PROFILE, { kind: 'thread' }, 't-1')]))
    expect(tabs.size).toBe(0)
    host.dispose()
  })

  it('keeps canonical home-owned bot tabs when a work thread archives or deletes, and closes direct work-owned tabs', async () => {
    const { host, tabs, erased } = setup(null)
    const canonical = host.background.openTab({ threadId: 'home-1', session: { kind: 'bot', botId: 'bot-1' }, openedBy: 'agent' }, context) as { id: string }
    const directWork = host.background.openTab({ threadId: 'work-1', session: { kind: 'bot', botId: 'bot-1' }, openedBy: 'agent' }, context) as { id: string }
    const localOnly = host.background.openTab({ threadId: 'work-private', session: { kind: 'bot', botId: 'bot-1' }, openedBy: 'agent' }, context) as { id: string }

    // Archiving a work thread closes only tabs directly owned by that work thread; canonical home page survives.
    host.threadArchived(PROFILE, 'work-1')
    expect(tabs.has(canonical.id)).toBe(true)
    expect(tabs.has(directWork.id)).toBe(false)
    expect(tabs.has(localOnly.id)).toBe(true)

    // Removing a private work thread closes its thread-owned tab without touching the canonical home page.
    host.threadRemoved(PROFILE, 'work-private')
    await vi.waitFor(() => expect(tabs.has(localOnly.id)).toBe(false))
    expect(tabs.has(canonical.id)).toBe(true)
    expect(erased).toEqual([browserPartition(PROFILE, { kind: 'thread' }, 'work-private')])

    // Forgetting the bot still closes canonical bot tabs and erases the bot partition.
    await host.background.forgetSession({ session: { kind: 'bot', botId: 'bot-1' }, erase: true }, context)
    expect(tabs.size).toBe(0)
    expect(erased).toContain(browserPartition(PROFILE, { kind: 'bot', botId: 'bot-1' }, 'home-1'))
    host.dispose()
  })
})

describe('agent tab bounds and targets', () => {
  it('closes no tab to make room, and lets agents\' pages open more only up to their limit', () => {
    const { host, tabs, popup, mayOpenPage } = setup({ id: 'home-1', botOwned: true, ownerBot: { botId: 'bot-1' } })
    const open = (threadId = 'home-1') => host.background.openTab({ threadId, session: { kind: 'bot', botId: 'bot-1' }, openedBy: 'agent' }, context) as { id: string }
    const first = open()
    host.background.control!(PROFILE, { tabId: first.id, epoch: 1, holder: 'agent' })
    for (let i = 0; i < 6; i++) open('work-1')
    for (let i = 0; i < 5; i++) {
      expect(mayOpenPage(first.id)).toBe(true)
      popup(first.id, `popup-${i}`)
    }
    // Twelve of one bot, whichever of its threads they are in; another browser has its own.
    expect(mayOpenPage(first.id)).toBe(false)
    const other = host.background.openTab({ threadId: 't-9', session: { kind: 'thread' }, openedBy: 'agent' }, context) as { id: string }
    expect(mayOpenPage(other.id)).toBe(true)
    open()
    expect(tabs.size).toBe(14)
    host.dispose()
  })

  it("tells the service who opened each tab: a page's own new tab is whose browsing it came from", async () => {
    const { host, popup } = setup({ id: 't-1' })
    const agents = host.background.openTab({ threadId: 't-1', session: { kind: 'thread' }, openedBy: 'agent' }, context) as { id: string }
    const persons = host.background.openTab({ threadId: 't-1', session: { kind: 'thread' }, openedBy: 'person' }, context) as { id: string }
    const holds = (tabId: string, epoch: number, holder: 'agent' | 'person' | 'idle') => host.background.control!(PROFILE, { tabId, epoch, holder })
    holds(agents.id, 1, 'agent')
    popup(agents.id, 'by-agent')
    holds(agents.id, 2, 'person')
    popup(agents.id, 'by-person')
    holds(agents.id, 3, 'idle')
    popup(agents.id, 'left-alone')
    holds(persons.id, 1, 'agent')
    popup(persons.id, 'agent-in-persons')
    holds(persons.id, 2, 'idle')
    popup(persons.id, 'persons-left-alone')
    expect(Object.fromEntries((await host.background.listTabs(context)).map((tab) => [tab.id, tab.openedBy]))).toEqual({
      [agents.id]: 'agent', [persons.id]: 'person', 'by-agent': 'agent', 'by-person': 'person', 'left-alone': 'agent',
      'agent-in-persons': 'agent', 'persons-left-alone': 'person'
    })
    host.dispose()
  })

  it('tracks bot run target under the home thread and clears only by actual source thread', () => {
    const { host } = setup({ id: 'home-1', botOwned: true, ownerBot: { botId: 'bot-1' } })
    const a = host.background.openTab({ threadId: 'home-1', session: { kind: 'bot', botId: 'bot-1' }, openedBy: 'agent' }, context) as { id: string }
    const b = host.background.openTab({ threadId: 'home-1', session: { kind: 'bot', botId: 'bot-1' }, openedBy: 'agent' }, context) as { id: string }
    const c = host.background.openTab({ threadId: 'home-1', session: { kind: 'bot', botId: 'bot-1' }, openedBy: 'agent' }, context) as { id: string }
    const mainFrame = {}
    const sender = { id: 1, mainFrame, on: () => undefined, once: () => undefined, send: () => undefined, isDestroyed: () => false }
    const window = { isDestroyed: () => false, webContents: sender, on: () => undefined, once: () => undefined }
    ;(host as unknown as { deps: { window: () => unknown } }).deps.window = () => window
    const targetOf = (threadId: string) => host.state({ sender, senderFrame: mainFrame } as never, threadId).agentTarget

    host.background.target!(PROFILE, 'run-1', b.id, 'home-1')
    host.background.target!(PROFILE, 'run-2', c.id, 'home-1')
    // Older run clearing does not wipe run-2's target on home.
    host.background.target!(PROFILE, 'run-1', null, 'home-1')
    expect(targetOf('home-1')).toEqual({ profileId: PROFILE, threadId: 'home-1', tabId: c.id })

    // Home -> work stale clear: earlier home target A cleared while work run B is newer must not erase B.
    host.background.target!(PROFILE, 'home-1', a.id, 'home-1')
    host.background.target!(PROFILE, 'run-1', b.id, 'home-1')
    host.background.target!(PROFILE, 'home-1', null, 'home-1')
    expect(targetOf('home-1')).toEqual({ profileId: PROFILE, threadId: 'home-1', tabId: b.id })
    host.dispose()
  })
})

describe('a partition opened again', () => {
  it('drops a queued removal of its folder', () => {
    const { host, kept } = setup({ id: 'home' })
    host.background.openTab({ threadId: 'home', session: { kind: 'bot', botId: 'bot-1' }, openedBy: 'agent' }, context)
    expect(kept).toEqual([browserPartition(PROFILE, { kind: 'bot', botId: 'bot-1' }, 'home')])
    host.dispose()
  })
})

describe('where the keyboard went after an input', () => {
  it('is answered with the page version it was read on, never one the page moved on from', async () => {
    const { host, page } = setup({ id: 't-1' })
    const tab = host.background.openTab({ threadId: 't-1', session: { kind: 'thread' }, openedBy: 'agent' }, context) as { id: string }
    const send = () => host.background.sendInput({ threadId: 't-1', tabId: tab.id, documentVersion: page.version, input: { kind: 'click', x: 0.5, y: 0.5 } }, context)
    expect(await send()).toMatchObject({ documentVersion: 1, focus: { kind: 'text' } })
    // The page moves on (a link the click followed) while the focus is read.
    page.onFocus = () => { page.version += 1 }
    const answer = await send()
    expect(answer.documentVersion).toBe(1)
    expect(answer.focus).toBeUndefined()
    host.dispose()
  })
})

describe("the desktop panel's open", () => {
  /** The window's page as the panel calls from it, with the service's answer to the `open` control. */
  function panel(control: (request: { op: string; threadId?: string }) => Promise<object>) {
    const { host, tabs, ...rest } = setup({ id: 'home', botOwned: true, ownerBot: { botId: 'bot-1' } })
    const order: string[] = []
    const mainFrame = {}
    const sender = { id: 1, mainFrame, on: () => undefined, once: () => undefined, send: () => undefined, isDestroyed: () => false }
    const window = { isDestroyed: () => false, webContents: sender, on: () => undefined, once: () => undefined }
    const deps = (host as unknown as { deps: { window: () => unknown; control: (profileId: string, request: { op: string; threadId?: string }) => Promise<object> } }).deps
    deps.window = () => window
    deps.control = async (_profileId, request) => {
      order.push(`${request.op} ${request.threadId}`)
      return control(request)
    }
    const caller = { sender, senderFrame: mainFrame } as never
    return { host, tabs, order, caller, ...rest }
  }

  it('asks the service to run an erase still waiting for that browser before any page opens', async () => {
    const { host, tabs, order, caller } = panel(async () => ({}))
    await host.open(caller, 'home')
    expect(order).toEqual(['open home'])
    expect([...tabs.values()]).toEqual([expect.objectContaining({ threadId: 'home', session: { kind: 'bot', botId: 'bot-1' } })])
  })

  it('opens nothing when that erase fails or the service cannot be asked', async () => {
    for (const failure of [new Error("This browser's old data could not be erased"), new Error('The browser is not connected to Mousse')]) {
      const { host, tabs, caller } = panel(async () => { throw failure })
      await expect(host.open(caller, 'home')).rejects.toMatchObject({ code: 'browser_refused', message: failure.message })
      expect(tabs.size).toBe(0)
    }
  })
})

describe('a person using a page on screen', () => {
  const at = async (answer: (request: Record<string, unknown>) => Promise<object> = async () => ({})) => {
    const w = setup({ id: 't-1' })
    const told: Array<Record<string, unknown>> = []
    const mainFrame = {}
    const sender = { id: 1, mainFrame, on: () => undefined, once: () => undefined, send: () => undefined, isDestroyed: () => false }
    const window = { isDestroyed: () => false, webContents: sender, on: () => undefined, once: () => undefined }
    Object.assign((w.host as unknown as { deps: object }).deps, {
      window: () => window,
      control: async (_profileId: string, request: Record<string, unknown>) => {
        if (request.op !== 'used') return {}
        told.push(request)
        return answer(request)
      }
    })
    const caller = { sender, senderFrame: mainFrame } as never
    const { selectedId } = await w.host.open(caller, 't-1')
    const uses = async () => { w.events().used!(selectedId!); await new Promise((resolve) => setTimeout(resolve, 0)) }
    const holds = (epoch: number, holder: 'agent' | 'idle' | 'asked' | 'person') => w.host.background.control!(PROFILE, { tabId: selectedId!, epoch, holder })
    return { ...w, told, caller, uses, holds, tabId: selectedId!, holder: () => w.host.state(caller, 't-1').controls }
  }

  it('is told to the service once for each page and hand, and takes a free tab', async () => {
    const lease = expect.stringMatching(/^bl_/)
    const w = await at(async ({ tabId, lease: by }) => ({ control: { tabId, epoch: 7, holder: 'person', lease: by } }))
    await w.uses()
    expect(w.told).toEqual([{ lease, op: 'used', threadId: 't-1', tabId: w.tabId, documentVersion: 1 }])
    expect(w.holder()).toMatchObject({ [w.tabId]: { epoch: 7, holder: 'you' } })
    // Theirs: every further press is their own, and nothing to tell.
    await w.uses()
    w.page.version += 1
    await w.uses()
    expect(w.told).toHaveLength(1)
    w.host.dispose()
  })

  it('says nothing while someone else holds the tab, says it of a page that waits for them, and again after a failure', async () => {
    let fails = true
    const w = await at(async () => { if (fails) throw new Error('The page changed'); return {} })
    w.holds(1, 'agent')
    await w.uses()
    expect(w.told).toEqual([])
    w.holds(2, 'asked')
    await w.uses()
    expect(w.told).toHaveLength(1)
    fails = false
    await w.uses()
    await w.uses()
    expect(w.told).toHaveLength(2)
    w.page.version += 1
    await w.uses()
    expect(w.told).toHaveLength(3)
    w.host.dispose()
  })

  it("counts Mousse's own toolbar as using it, and the page takes the keyboard for it alone", async () => {
    const w = await at()
    await w.host.background.navigate({ threadId: 't-1', tabId: w.tabId, documentVersion: w.page.version, to: { url: 'https://example.org/agent' } }, context)
    expect(w.keys).toEqual([])
    w.went.length = 0
    w.host.navigate(w.caller, 't-1', w.tabId, 'https://example.org/')
    expect(w.keys).toEqual([w.tabId])
    expect(w.told).toEqual([expect.objectContaining({ op: 'used', tabId: w.tabId })])
    expect(w.went).toEqual([`${w.tabId} https://example.org/`])
    w.host.dispose()
  })

  it('opens a link of the chat in a new tab that leaves the keyboard where it was, and no tab for another kind of address', async () => {
    const w = await at()
    w.went.length = 0
    const before = w.tabs.size
    const { selectedId } = await w.host.open(w.caller, 't-1', 'https://example.org/linked')
    expect(selectedId).not.toBe(w.tabId)
    expect(w.went).toEqual([`${selectedId} https://example.org/linked`])
    expect(w.keys).toEqual([])
    await expect(w.host.open(w.caller, 't-1', 'file:///etc/hosts')).rejects.toMatchObject({ code: 'browser_refused' })
    expect(w.tabs.size).toBe(before + 1)
    w.host.dispose()
  })
})

describe('a button remote input pressed and never let go', () => {
  it('is let go when control of the tab changes hands, and only then', async () => {
    const { host, letGo } = setup({ id: 't-1' })
    const tab = host.background.openTab({ threadId: 't-1', session: { kind: 'thread' }, openedBy: 'agent' }, context) as { id: string }
    const control = (epoch: number, holder: 'agent' | 'person', lease?: string) =>
      host.background.control!(PROFILE, { tabId: tab.id, epoch, holder, ...(lease ? { lease } : {}) })
    control(1, 'agent')
    letGo.length = 0
    // The phone takes it: a change of hands (the registry lets go of nothing while nothing is pressed).
    control(2, 'person')
    expect(letGo).toEqual([tab.id])
    letGo.length = 0
    // Its page moves on under the same holder, mid long-press: the press stays.
    control(3, 'person')
    expect(letGo).toEqual([])
    // The desktop takes it over mid long-press: a new holder, so whatever the phone held down is let go.
    control(4, 'person', 'bl_desktopwindowpage1')
    expect(letGo).toEqual([tab.id])
    // Handed back to the agent.
    control(5, 'agent')
    expect(letGo).toEqual([tab.id, tab.id])
    host.dispose()
  })
})

describe('a person at another device moving a tab of a thread on', () => {
  it('goes to a web address, back or reload only in that thread’s tab, and only on the page they saw', async () => {
    const { host, page, went } = setup({ id: 't-1' })
    const tab = host.background.openTab({ threadId: 't-1', session: { kind: 'thread' }, openedBy: 'agent' }, context) as { id: string }
    const go = (params: Record<string, unknown>) => {
      const message = parseBrowserHostDownstreamMessage({ kind: 'request', hostSessionId: 'bh_abcdefghijklmnop', requestId: 'br_test_1234', op: 'navigate', params })
      return message && message.kind === 'request' && message.op === 'navigate' ? message.params : null
    }
    const url = go({ threadId: 't-1', tabId: tab.id, documentVersion: page.version, to: { url: 'https://example.org/next' } })!
    await host.background.navigate(url, context)
    await host.background.navigate(go({ threadId: 't-1', tabId: tab.id, documentVersion: page.version, to: { history: 'back' } })!, context)
    expect(went).toEqual([`${tab.id} https://example.org/next`, `${tab.id} back`])
    // It answers whether the page let the tab go.
    expect(await host.background.navigate(go({ threadId: 't-1', tabId: tab.id, documentVersion: page.version, to: { history: 'reload' } })!, context)).toBe(true)
    // Not a web address, or not one of these moves: never a request.
    expect(go({ threadId: 't-1', tabId: tab.id, documentVersion: 1, to: { url: 'file:///etc/passwd' } })).toBeNull()
    expect(go({ threadId: 't-1', tabId: tab.id, documentVersion: 1, to: { history: 'home' } })).toBeNull()
    // The page moved on since; another thread's tab is not this thread's.
    await expect(async () => host.background.navigate({ threadId: 't-1', tabId: tab.id, documentVersion: page.version + 1, to: { history: 'reload' } }, context)).rejects.toMatchObject({ code: 'stale_document' })
    await expect(async () => host.background.navigate({ threadId: 't-2', tabId: tab.id, documentVersion: page.version, to: { history: 'reload' } }, context)).rejects.toMatchObject({ code: 'unauthorized_thread' })
    expect(went).toHaveLength(3)
    host.dispose()
  })
})
