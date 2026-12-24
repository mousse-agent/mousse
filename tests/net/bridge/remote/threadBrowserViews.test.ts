/**
 * A thread's browser as the user's phones and other computers watch and use it: a live view on the thread's own lane (a
 * `mousse.rpc` stream whose first message is a `browser.watch`), and holds, input and tabs, answered as a bot's are
 * (`BrowserViews`). A device reaches only that thread's tabs, under its access read again on each change.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserViews } from '../../../../src/mms/bridge/remote/browserViews'
import { THREAD, computer as anyComputer, liveView, type Device } from './browserViewFakes'

const ON = { threadId: THREAD }

function computer() {
  const c = anyComputer()
  c.host.pages[0]!.threadId = THREAD
  c.host.pages[1]!.threadId = 'thread-2'
  return c
}
/** A phone's view of the thread: it says its page's size. */
const threadView = (link: Device['link'], viewId = 'v1') => {
  const view = liveView(link, { on: ON, viewId })
  return { ...view, get ended() { return view.ended }, watch: (extra: Record<string, unknown> = {}) => view.watch({ page: { width: 400, height: 300 }, ...extra }) }
}

const open: Array<{ close(): void }> = []
afterEach(() => {
  for (const view of open.splice(0)) view.close()
})

describe("a thread's browser on its lane", () => {
  it('answers a browser.watch with the thread’s own tabs, then pictures in parts, each after the last was acked', async () => {
    const { device } = computer()
    const { link } = device()
    const view = threadView(link)
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    expect(view.answers()[0]!.header).toMatchObject({ t: 'view', acks: true, browser: { open: true, tabId: 'tab-a', holder: 'bot', tab: { pageKey: 'tab-a.3' }, tabOperations: ['show', 'new', 'close'] } })
    expect((view.answers()[0]!.header.browser as { tabs: unknown[] }).tabs).toEqual([{ id: 'tab-a', url: 'https://example.org/a', title: 'A' }])
    expect(view.pictures()[0]!.header.event).toMatchObject({ watchId: 'w1', frame: { mimeType: 'image/jpeg', pageKey: 'tab-a.3' } })
    expect(view.pictures()[0]!.picture!.toString()).toBe('first'.repeat(30_000))
  })

  it('holds, taps on the picture the person saw once per number, checks focus and the page, shows only its tabs, and hands back', async () => {
    const { host, views, device } = computer()
    const { link, caller: as } = device()
    const view = threadView(link)
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    const picture = view.pictures()[0]!.header.n as number
    const taken = await views.hold(as, ON, 'v1', { op: 'take' })
    expect(taken.browser).toMatchObject({ holder: 'this-view' })
    expect(host.controls.get('tab-a')!.current.kind).toBe('human')
    const send = (inputs: Parameters<BrowserViews['send']>[4]) => views.send(as, ON, 'v1', taken.hold!.id, inputs)
    expect(await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).toEqual({ acks: [{ seq: 1, status: 'applied', focus: { kind: 'none', generation: 7 } }], lastSeq: 1 })
    // A lost reply's input sent again is a duplicate, never applied twice.
    expect((await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks).toEqual([{ seq: 1, status: 'duplicate' }])
    expect(host.typed).toEqual([{ tabId: 'tab-a', version: 3, input: { kind: 'click', x: 0.25, y: 0.5 } }])
    // Typing for a field the keyboard left is refused; so is a tap on a page that is gone.
    host.pages[0]!.focus = { kind: 'password', generation: 8 }
    expect((await send([{ seq: 2, focus: 7, input: { kind: 'type', text: 'secret' } }])).acks[0]).toMatchObject({ status: 'refused', reason: 'focus-changed' })
    host.pages[0]!.documentVersion = 4
    expect((await send([{ seq: 3, picture, input: { kind: 'click', x: 10, y: 10 } }])).acks[0]).toMatchObject({ status: 'refused', reason: 'page-changed' })
    expect(host.typed).toHaveLength(1)
    // Another thread's tab is not this one's to show.
    await expect(views.tab(as, ON, 'v1', { op: 'show', tabId: 'tab-x' })).rejects.toMatchObject({ code: 'conflict' })
    await views.hold(as, ON, 'v1', { op: 'release', holdId: taken.hold!.id })
    expect(host.controls.get('tab-a')!.current.kind).toBe('idle')
    await expect(send([{ seq: 4, input: { kind: 'type', text: 'x' } }])).rejects.toMatchObject({ details: { reason: 'hold_ended' } })
  })

  it('keeps the hold for the same device and person across a restarted view; another person or device never carries it', async () => {
    const { host, views, device } = computer()
    const { link, caller: as } = device()
    const first = threadView(link, 'v1')
    open.push(first)
    first.watch()
    await vi.waitFor(() => expect(first.pictures()).toHaveLength(1))
    const picture = first.pictures()[0]!.header.n as number
    const taken = await views.hold(as, ON, 'v1', { op: 'take' })
    expect((await views.send(as, ON, 'v1', taken.hold!.id, [{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks[0]).toMatchObject({ status: 'applied' })
    // The phone's keyboard opens: a new view watches and takes again, and the old one gives back as it closes.
    const second = threadView(link, 'v2')
    open.push(second)
    second.watch({ viewId: 'v2' })
    await vi.waitFor(() => expect(second.pictures().length).toBeGreaterThan(0))
    const again = await views.hold(as, ON, 'v2', { op: 'take' })
    expect(again.hold).toMatchObject({ id: taken.hold!.id, lastSeq: 1 })
    expect(again.browser).toMatchObject({ holder: 'this-view' })
    await views.hold(as, ON, 'v1', { op: 'release', holdId: taken.hold!.id })
    expect(host.controls.get('tab-a')!.current.kind).toBe('human')
    // The old view's input on its way applies once; the new view types on with the same hold.
    expect((await views.send(as, ON, 'v1', taken.hold!.id, [{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks).toEqual([{ seq: 1, status: 'duplicate' }])
    expect((await views.send(as, ON, 'v2', taken.hold!.id, [{ seq: 2, focus: 7, input: { kind: 'type', text: 'hi' } }])).acks[0]).toMatchObject({ status: 'applied' })
    expect(host.typed.map((entry) => entry.input)).toEqual([{ kind: 'click', x: 0.25, y: 0.5 }, { kind: 'text', text: 'hi' }])
    // Another person on the same device, or another device, with the hold's id: refused, nothing typed.
    const stranger = { ...as, user: 'someone-else' } as typeof as
    await expect(views.send(stranger, ON, 'v2', taken.hold!.id, [{ seq: 3, input: { kind: 'type', text: 'x' } }])).rejects.toMatchObject({ details: { reason: 'hold_ended' } })
    const other = device()
    await expect(views.send(other.caller, ON, 'v2', taken.hold!.id, [{ seq: 3, input: { kind: 'type', text: 'x' } }])).rejects.toMatchObject({ details: { reason: 'hold_ended' } })
    expect(host.typed).toHaveLength(2)
  })

  it('keeps the hold when the view stream drops and the phone watches again', async () => {
    const { host, views, device } = computer()
    const { link, caller: as } = device()
    const first = threadView(link, 'v1')
    open.push(first)
    first.watch()
    await vi.waitFor(() => expect(first.pictures()).toHaveLength(1))
    const taken = await views.hold(as, ON, 'v1', { op: 'take' })
    first.close()
    const back = threadView(link, 'v3')
    open.push(back)
    back.watch({ viewId: 'v3' })
    await vi.waitFor(() => expect(back.pictures().length).toBeGreaterThan(0))
    const again = await views.hold(as, ON, 'v3', { op: 'take' })
    expect(again.hold!.id).toBe(taken.hold!.id)
    expect((await views.send(as, ON, 'v3', again.hold!.id, [{ seq: 1, focus: 7, input: { kind: 'type', text: 'ok' } }])).acks[0]).toMatchObject({ status: 'applied' })
    expect(host.typed.map((entry) => entry.input)).toEqual([{ kind: 'text', text: 'ok' }])
  })

  it('opens a tab at an address and closes one as the phone asks: the view follows the new tab, and its hold goes with it', async () => {
    const { host, views, device } = computer()
    const { caller: as } = device()
    const taken = await views.hold(as, ON, 'v1', { op: 'take' })
    const opened = await views.tab(as, ON, 'v1', { op: 'new', url: 'https://example.org/new' })
    expect(host.done).toEqual([`open ${THREAD} https://example.org/new`])
    expect(opened.browser).toMatchObject({ tabId: 'tab-new-1', holder: 'this-view', tab: { url: 'https://example.org/new' } })
    expect(opened.browser.tabs.map((tab) => tab.id)).toEqual(['tab-a', 'tab-new-1'])
    expect(host.controls.get('tab-new-1')!.current.kind).toBe('human')
    expect(opened.hold!.id).not.toBe(taken.hold!.id)
    // A blank one opens too; closing a tab leaves its view on another.
    await views.tab(as, ON, 'v1', { op: 'new' })
    const closed = await views.tab(as, ON, 'v1', { op: 'close', tabId: 'tab-new-2' })
    expect(host.done.at(-1)).toBe('close tab-new-2')
    expect(closed.browser.tabs.map((tab) => tab.id)).toEqual(['tab-a', 'tab-new-1'])
    // Another thread's tab is not this one's to close; nor is a tab another device holds.
    await expect(views.tab(as, ON, 'v1', { op: 'close', tabId: 'tab-x' })).rejects.toMatchObject({ details: { reason: 'browser_tab_not_ready' } })
    const held = (await views.hold(as, ON, 'v1', { op: 'take' })).browser.tabId!
    const other = device()
    await expect(views.tab(other.caller, ON, 'v9', { op: 'close', tabId: held })).rejects.toMatchObject({ details: { reason: 'held_elsewhere' } })
    expect(host.pages.map((page) => page.id)).toContain(held)
  })

  it('goes to an address, back and reloads from the address bar under the hold, on the page the person saw', async () => {
    const { host, views, device } = computer()
    const { link, caller: as } = device()
    const view = threadView(link)
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    const taken = await views.hold(as, ON, 'v1', { op: 'take' })
    const send = (inputs: Parameters<BrowserViews['send']>[4]) => views.send(as, ON, 'v1', taken.hold!.id, inputs)
    // In one batch no new picture is taken: after the address, Back still names the page before, which moved on.
    const { acks } = await send([{ seq: 1, input: { kind: 'navigate', url: 'https://example.org/next' } }, { seq: 2, input: { kind: 'back' } }])
    expect(acks.map((ack) => [ack.status, ack.reason])).toEqual([['applied', undefined], ['refused', 'page-changed']])
    expect(host.done).toEqual(['navigate tab-a https://example.org/next'])
    await vi.waitFor(() => expect(view.pictures().some((entry) => (entry.header.event as { frame: { pageKey: string } }).frame.pageKey === 'tab-a.4')).toBe(true))
    expect((await send([{ seq: 3, input: { kind: 'reload' } }])).acks[0]).toMatchObject({ status: 'applied' })
    // Only an address of the web.
    expect((await send([{ seq: 4, input: { kind: 'navigate', url: 'file:///etc/passwd' } }])).acks[0]).toMatchObject({ status: 'refused', reason: 'invalid' })
    expect(host.done).toEqual(['navigate tab-a https://example.org/next', 'navigate tab-a reload'])
    // Without the hold, nothing goes.
    await views.hold(as, ON, 'v1', { op: 'release', holdId: taken.hold!.id })
    await expect(send([{ seq: 5, input: { kind: 'reload' } }])).rejects.toMatchObject({ details: { reason: 'hold_ended' } })
    expect(host.done).toHaveLength(2)
  })

  it('ends the hold when the device may no longer use it, and the view when it may no longer watch or the thread is not shared', async () => {
    const c = computer()
    const { link, caller: as } = c.device()
    const view = threadView(link)
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    await c.views.hold(as, ON, 'v1', { op: 'take' })
    c.access.use = false
    c.changed()
    expect(c.host.controls.get('tab-a')!.current.kind).toBe('idle')
    await vi.waitFor(() => expect(view.updates().some((event) => event.holdEnded === 'expired')).toBe(true))
    c.access.shared.delete(THREAD)
    c.changed()
    await vi.waitFor(() => expect(view.errors().some((entry) => entry.header.reason === 'stream_unknown')).toBe(true))
    // A new watch of it is refused as gone; one of another thread at a device that may not view, as forbidden.
    const again = threadView(link)
    open.push(again)
    again.watch()
    await vi.waitFor(() => expect(again.ended).toBeDefined())
    c.access.view = false
    const other = threadView(link)
    open.push(other)
    other.watch({ threadId: 'thread-2' })
    await vi.waitFor(() => expect(other.ended).toBe('forbidden'))
  })

  it('refuses a malformed watch', async () => {
    const { device } = computer()
    const { link } = device()
    for (const extra of [{ threadId: 'not a thread' }, { fps: 0 }, { watchId: 'w 1' }]) {
      const view = threadView(link)
      open.push(view)
      view.watch(extra)
      await vi.waitFor(() => expect(view.ended).toBe('bad_request'))
    }
  })

  it('carries asks to controlling callers only, resumes under the hold, and resizes only while held (Option C)', async () => {
    const c = computer()
    const control = c.host.controls.observe('tab-a', 3)
    control.claim('run-1')
    control.ask('run-1', 'Enter your code')
    const askId = control.openAsk!.askId
    const { link, caller: as } = c.device()
    const view = threadView(link, 'v1')
    open.push(view)

    // Watching alone with a phone page never resizes.
    view.watch({ page: { width: 390, height: 700, scale: 3 } })
    await vi.waitFor(() => expect(view.answers()).toHaveLength(1))
    expect(c.host.pageSizes).toEqual([])
    expect(view.answers()[0]!.header.browser).toMatchObject({
      ask: { tabId: 'tab-a', requestId: askId },
      hostAsks: [{ requestId: askId, tabId: 'tab-a', reason: 'Enter your code' }]
    })

    // View-only caller sees no ask or hostAsks.
    c.access.use = false
    const readonly = await c.views.get(as, ON, 'v1')
    expect(readonly.browser.ask).toBeUndefined()
    expect(readonly.browser.hostAsks).toBeUndefined()
    c.access.use = true

    // Take control applies phone page size; Resume clears ask and keeps hold; Release restores desktop layout and wakes run.
    const taken = await c.views.hold(as, ON, 'v1', { op: 'take' })
    expect(c.host.pageSizes).toEqual([{ threadId: THREAD, tabId: 'tab-a', page: { width: 390, height: 700, scale: 2 } }])
    const resumed = await c.views.resume(as, ON, 'v1', taken.hold!.id, askId)
    expect(resumed.browser.holder).toBe('this-view')
    expect(resumed.browser.ask).toBeUndefined()
    await c.views.hold(as, ON, 'v1', { op: 'release', holdId: taken.hold!.id })
    expect(c.host.pageSizes.at(-1)).toEqual({ threadId: THREAD, tabId: 'tab-a', page: null })
    expect(control.current).toMatchObject({ kind: 'agent', runId: 'run-1' })
  })
})
