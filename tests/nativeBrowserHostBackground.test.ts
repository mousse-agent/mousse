/**
 * The desktop browser host's background side, with a fake tab registry: a thread's site data is erased only once its
 * delete is final (a thread still being deleted, which an undo may bring back, only has its tabs closed); a tab opened
 * in a partition drops a removal of its folder still queued; the panel opens nothing before an erase still waiting for
 * its browser ran; the service is told who opened each tab and, once a page, that a person used it; and a tab is
 * reached only for its own thread and profile, on the page seen.
 */
import { describe, expect, it, vi } from 'vitest'
import { NativeBrowserHost, threadLookupRefusal, type NativeBrowserHostDeps } from '../src/main/browser/NativeBrowserHost'
import { browserPartition, type BrowserOwner, type NativeTabEvents } from '../src/main/browser/NativeTabs'
import { parseBrowserHostTabControl } from '../src/shared/browserHostTransport'
import type { BrowserThreadFacts } from '../src/shared/nativeBrowser'

const PROFILE = 'profile-a'
const context = { profileId: PROFILE, requestId: 'br_test_1234', signal: new AbortController().signal }

/** `control`: the service's answer to what the window's page asks of it. */
function setup(answer: BrowserThreadFacts | null | 'deleting', control?: NativeBrowserHostDeps['control']) {
  const tabs = new Map<string, BrowserOwner>()
  const closedThreads: string[] = []
  const erased: string[] = []
  const kept: string[] = []
  const went: string[] = []
  let next = 0
  const page = { version: 1 }
  let events!: NativeTabEvents
  const fakeTabs = {
    open: (owner: BrowserOwner) => { const id = `tab-${++next}`; tabs.set(id, owner); return id },
    info: (id: string) => ({ id, url: '', title: '', loading: false, canGoBack: false, canGoForward: false }),
    ownerOf: (id: string) => tabs.get(id),
    documentVersion: () => page.version,
    pageCount: () => 1,
    pendingUrl: () => undefined,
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
    dispose: () => undefined,
    setLocked: () => undefined,
    onScreen: () => false,
    unloaded: () => false,
    usedNow: () => undefined,
    letGo: async () => undefined,
    go: async (id: string, action: string) => went.push(`${id} ${action}`) > 0
  }
  const mainFrame = {}
  const sender = { id: 1, mainFrame, on: () => undefined, once: () => undefined, send: () => undefined, isDestroyed: () => false }
  const window = { isDestroyed: () => false, webContents: sender, on: () => undefined, once: () => undefined }
  const host = new NativeBrowserHost({
    window: () => window as never,
    profileOf: () => PROFILE,
    thread: async () => answer,
    createTabs: (given) => { events = given; return fakeTabs as never },
    ...(control ? { control } : {}),
    erasePartition: async (partition) => { erased.push(partition); return true },
    keepPartition: (partition) => { kept.push(partition) }
  })
  /** A page's own new tab, as the registry announces it. */
  const popup = (openerId: string, id: string) => {
    tabs.set(id, tabs.get(openerId)!)
    events.popup!(openerId, id, { background: true })
  }
  return { host, tabs, closedThreads, erased, kept, page, went, popup, events: () => events, caller: { sender, senderFrame: mainFrame } as never }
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
    // An erase is asked for in the same turn as the tabs close (the next test).
    await vi.waitFor(() => expect(closedThreads).toEqual(['t-1']))
    expect(tabs.size).toBe(0)
    expect(erased).toEqual([])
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

it('lets a page go only when nobody but a person here had the tab', () => {
  const { host, events } = setup({ id: 't-1' })
  const { id: tabId } = host.background.openTab({ threadId: 't-1', session: { kind: 'thread' }, openedBy: 'agent' }, context) as { id: string }
  const lease = 'bl_' + 'a'.repeat(32)
  const mayGo = [{ holder: 'idle' }, { holder: 'person', lease }]
  const stays = [
    { holder: 'agent' }, { holder: 'asked', asks: 'Sign in' }, { holder: 'paused' },
    // On another device, and here while a run waits for them.
    { holder: 'person' }, { holder: 'person', lease, interrupted: true }
  ]
  const answers = [...mayGo, ...stays].map((control, index) => {
    host.background.control!(PROFILE, parseBrowserHostTabControl({ tabId, epoch: index + 1, ...control })!)
    return events().mayUnload!(tabId)
  })
  expect(answers).toEqual([true, true, false, false, false, false, false])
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

it('drops a queued removal of the folder of a partition opened again', () => {
  const { host, kept } = setup({ id: 'home' })
  host.background.openTab({ threadId: 'home', session: { kind: 'bot', botId: 'bot-1' }, openedBy: 'agent' }, context)
  expect(kept).toEqual([browserPartition(PROFILE, { kind: 'bot', botId: 'bot-1' }, 'home')])
  host.dispose()
})

it('opens nothing from the desktop panel when an erase still waiting for that browser fails or the service cannot be asked', async () => {
  for (const failure of [new Error("This browser's old data could not be erased"), new Error('The browser is not connected to Mousse')]) {
    const { host, tabs, caller } = setup({ id: 'home', botOwned: true, ownerBot: { botId: 'bot-1' } }, async () => { throw failure })
    await expect(host.open(caller, 'home')).rejects.toMatchObject({ code: 'browser_refused' })
    expect(tabs.size).toBe(0)
  }
})

it('tells the service a person uses a page once, and not while someone else holds the tab, but for one that waits for them, after a failure and on a new page', async () => {
  let fails = true
  const told: unknown[] = []
  const w = setup({ id: 't-1' }, async (_profileId, request) => {
    if (request.op !== 'used') return {}
    told.push(request)
    if (fails) throw new Error('The page changed')
    return {}
  })
  const { selectedId } = await w.host.open(w.caller, 't-1')
  const uses = async () => { w.events().used!(selectedId!); await new Promise((resolve) => setTimeout(resolve, 0)) }
  const holds = (epoch: number, holder: 'agent' | 'asked') => w.host.background.control!(PROFILE, { tabId: selectedId!, epoch, holder })
  holds(1, 'agent')
  await uses()
  expect(told).toEqual([])
  holds(2, 'asked')
  await uses()
  expect(told).toHaveLength(1)
  fails = false
  await uses()
  await uses()
  expect(told).toHaveLength(2)
  w.page.version += 1
  await uses()
  expect(told).toHaveLength(3)
  w.host.dispose()
})

it('pictures, types in and moves on a tab only for its own thread and profile, and only on the page seen', async () => {
  const { host, page, went } = setup({ id: 't-1' })
  const tab = host.background.openTab({ threadId: 't-1', session: { kind: 'thread' }, openedBy: 'agent' }, context) as { id: string }
  const seen = { threadId: 't-1', tabId: tab.id, documentVersion: page.version }
  const input = { kind: 'key', key: 'Enter' } as const
  const to = { history: 'reload' } as const
  for (const [at, by] of [[{ ...seen, threadId: 't-2' }, context], [seen, { ...context, profileId: 'profile-b' }]] as const) {
    await expect(host.background.captureFrame(at, by)).rejects.toMatchObject({ code: 'unauthorized_thread' })
    await expect(host.background.sendInput({ ...at, input }, by)).rejects.toMatchObject({ code: 'unauthorized_thread' })
    await expect(host.background.navigate({ ...at, to }, by)).rejects.toMatchObject({ code: 'unauthorized_thread' })
  }
  page.version += 1
  await expect(host.background.sendInput({ ...seen, input }, context)).rejects.toMatchObject({ code: 'stale_document' })
  await expect(host.background.navigate({ ...seen, to }, context)).rejects.toMatchObject({ code: 'stale_document' })
  expect(went).toEqual([])
  expect(await host.background.navigate({ ...seen, documentVersion: page.version, to }, context)).toBe(true)
  expect(went).toEqual([`${tab.id} reload`])
  host.dispose()
})
