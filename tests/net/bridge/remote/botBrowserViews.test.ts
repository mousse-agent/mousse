/**
 * A bot's browser as the user's phones and other computers watch and use it: the calls `browser.get`, `hold`, `send`,
 * `tab` and `resume`, and its live view, a `mousse.botview` stream whose first message is a `browser.watch`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NetError } from '../../../../src/shared/net'
import { BrowserHostTransportError, type BrowserHostFocus } from '../../../../src/shared/browserHostTransport'
import { browserMethods } from '../../../../src/mms/bridge/remote/browserCalls'
import { BOT, computer, liveView, refusal } from './browserViewFakes'

const open: Array<{ close(): void }> = []
afterEach(() => {
  for (const view of open.splice(0)) view.close()
})

describe('the calls on a bot’s browser', () => {
  it('check every value before anything runs', () => {
    const rows = browserMethods(computer().views)
    const valid = (method: string, params: unknown) => (rows.find((row) => row.method === method)!.validate!(params) as { params: unknown }).params
    const bad = (method: string, params: unknown) => expect(() => valid(method, params), JSON.stringify(params)).toThrow(NetError)
    bad('browser.get', { botId: BOT, viewId: 'not an id!' })
    bad('browser.get', { botId: BOT, frame: true })
    expect(valid('browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'take' } })).toEqual({ viewId: 'v1', request: { op: 'take' } })
    bad('browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'renew', holdId: 'h1' } })
    bad('browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'grab' } })
    const sent = { seq: 1, picture: 4, focus: 9, input: { kind: 'type', text: 'hi' } }
    expect(valid('browser.send', { botId: BOT, viewId: 'v1', holdId: 'hold_12', inputs: [sent, { seq: 2, skip: true }] })).toMatchObject({ inputs: [sent, { seq: 2, skip: true }] })
    bad('browser.send', { botId: BOT, viewId: 'v1', holdId: 'hold_12', inputs: [] })
    bad('browser.send', { botId: BOT, viewId: 'v1', holdId: 'hold_12', inputs: [{ seq: 0, input: { kind: 'click', x: 1, y: 1 } }] })
    // Files come from the computer's own file dialog alone.
    bad('browser.send', { botId: BOT, viewId: 'v1', holdId: 'hold_12', inputs: [{ seq: 1, input: { kind: 'files', token: 'files_abcdefgh' } }] })
    bad('browser.resume', { botId: BOT, viewId: 'v1', holdId: 'bad', requestId: 'ask_1' })
    bad('browser.resume', { botId: BOT, viewId: 'v1', holdId: 'hold_12', requestId: 'bad id' })
    bad('browser.tab', { botId: BOT, viewId: 'v1', request: { op: 'steal', tabId: 'tab-a' } })
    bad('browser.tab', { botId: BOT, viewId: 'v1', request: { op: 'new', url: 'javascript:alert(1)' } })
  })

  it('get answers with the bot’s own tabs only', async () => {
    const c = computer()
    const { browser } = await c.call('browser.get', { botId: BOT }, c.device()) as { browser: Record<string, unknown> }
    expect(browser).toEqual({
      open: true, holder: 'bot', canUse: true, tabId: 'tab-a',
      tab: { url: 'https://example.org/a', title: 'A', pageKey: 'tab-a.3' },
      tabs: [{ id: 'tab-a', url: 'https://example.org/a', title: 'A' }],
      tabOperations: ['show', 'close'], loading: false
    })
  })
})

describe('a bot’s live view', () => {
  it('answers a watch, then pushes pictures in parts with their number, page key, viewport and size, each after the last was acked', async () => {
    const { device, host } = computer()
    const { link } = device()
    const view = liveView(link, { acks: false })
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    expect(view.answers()[0]!.header).toMatchObject({ t: 'view', acks: true, browser: { open: true, tabId: 'tab-a', holder: 'bot', tab: { pageKey: 'tab-a.3' } } })
    const first = view.pictures()[0]!
    expect(first.header).toMatchObject({ t: 'update', n: expect.any(Number), pieces: Math.ceil(30_000 * 5 / (48 * 1024)) })
    expect(first.header.event).toMatchObject({ watchId: 'w1', viewport: { width: 400, height: 300 }, frame: { mimeType: 'image/jpeg', width: 800, height: 600, id: first.header.n, pageKey: 'tab-a.3' } })
    expect(first.picture!.toString()).toBe('first'.repeat(30_000))
    // Nothing more goes until this picture is acked, even as the page changes.
    host.pages[0]!.picture = 'second'
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(view.pictures()).toHaveLength(1)
    view.ack(view.unacked[0]!)
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(2))
    expect(view.pictures()[1]!.picture!.toString()).toBe('second'.repeat(30_000))
    expect((view.pictures()[1]!.header.n as number) > (first.header.n as number)).toBe(true)
    // The viewport was told once, with the first picture.
    expect(view.pictures()[1]!.header.event).not.toHaveProperty('viewport')
  })

  it('sends a picture again only when the page changed, and renews on each watch', async () => {
    const { device, host } = computer()
    const view = liveView(device().link)
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    const before = host.captures.mock.calls.length
    await vi.waitFor(() => expect(host.captures.mock.calls.length).toBeGreaterThan(before + 3))
    expect(view.pictures()).toHaveLength(1)
    view.watch()
    await vi.waitFor(() => expect(view.answers()).toHaveLength(2))
    host.pages[0]!.documentVersion = 4
    host.pages[0]!.picture = 'moved'
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(2))
    expect(view.pictures()[1]!.header.event).toMatchObject({ tab: { pageKey: 'tab-a.4' }, frame: { pageKey: 'tab-a.4' } })
  })

  it('ends a view whose watch is not renewed, and refuses a watch of a bot out of reach, at Off, or malformed', async () => {
    const c = computer()
    const view = liveView(c.device().link)
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    c.clock.offset = 16_000
    await vi.waitFor(() => expect(view.ended).toBeDefined())
    expect(c.views.viewCount).toBe(0)

    c.clock.offset = 0
    c.access.reach = false
    const unreachable = liveView(c.device().link)
    unreachable.watch()
    // The refusal is the stream's reset reason, which the phone reads as the view's end (`ThreadViewStream.errorOf`).
    await vi.waitFor(() => expect(unreachable.ended).toBe('stream_unknown'))

    c.access.reach = true
    c.access.level = 'off'
    const off = liveView(c.device().link)
    off.watch()
    await vi.waitFor(() => expect(off.ended).toBe('forbidden'))

    c.access.level = 'full'
    const malformed = liveView(c.device().link)
    malformed.watch({ width: 0 })
    await vi.waitFor(() => expect(malformed.ended).toBe('bad_request'))
  })

  it('ends a view at once when the device loses its reach (forbidden)', async () => {
    const c = computer()
    const view = liveView(c.device().link)
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    c.access.level = 'off'
    c.changed()
    await vi.waitFor(() => expect(view.ended).toBeDefined())
    expect(view.heard.at(-1)!.header).toEqual({ t: 'end', reason: 'forbidden' })
  })
})

describe('a hold and its input', () => {
  /** A phone that watches with view `v1` and takes control: its picture, hold and focus. */
  async function held(c = computer(), options: { acks?: boolean } = {}) {
    const phone = c.device()
    const view = liveView(phone.link, { viewId: 'v1', ...(options.acks === false ? { acks: false } : {}) })
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    const taken = await c.call('browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'take' } }, phone) as {
      browser: Record<string, unknown>
      hold: { id: string; lastSeq: number; computer: string }
    }
    const picture = view.pictures()[0]!.header.n as number
    const send = (inputs: unknown[]) => c.call('browser.send', { botId: BOT, viewId: 'v1', holdId: taken.hold.id, inputs }, phone) as Promise<{ acks: Array<Record<string, unknown>>; lastSeq: number }>
    return { c, phone, view, taken, picture, send }
  }

  it('takes the followed tab: its control is the person’s, its id names the control epoch, and the view is told', async () => {
    const { c, view, taken } = await held()
    const control = c.host.controls.get('tab-a')!.current
    expect(control.kind).toBe('human')
    expect(taken.hold).toEqual({ id: `hold_${control.epoch}`, lastSeq: 0, computer: 'Desk' })
    expect(taken.browser).toMatchObject({ holder: 'this-view', hold: taken.hold })
    await vi.waitFor(() => expect(view.updates().some((event) => event.holder === 'this-view')).toBe(true))
    // Where the keyboard is goes to the view that holds the tab.
    await vi.waitFor(() => expect(view.updates().some((event) => (event.focus as BrowserHostFocus | undefined)?.generation === 7)).toBe(true))
  })

  it('places a tap at the page’s CSS pixels on the picture the person saw, once per number', async () => {
    const { c, picture, send } = await held()
    const answer = await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])
    expect(answer).toEqual({ acks: [{ seq: 1, status: 'applied', focus: { kind: 'none', generation: 7 } }], lastSeq: 1 })
    expect(c.host.typed).toEqual([{ tabId: 'tab-a', version: 3, input: { kind: 'click', x: 0.25, y: 0.5 } }])
    // A retry of the same number is a duplicate, never applied again; a number past the next is a gap.
    expect((await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks).toEqual([{ seq: 1, status: 'duplicate' }])
    expect((await send([{ seq: 3, picture, input: { kind: 'click', x: 1, y: 1 } }])).acks[0]).toMatchObject({ seq: 3, status: 'refused', reason: 'gap' })
    expect(c.host.typed).toHaveLength(1)
    // A skip uses its number and applies nothing.
    expect(await send([{ seq: 2, skip: true }])).toEqual({ acks: [{ seq: 2, status: 'refused', reason: 'skipped', text: 'Skipped' }], lastSeq: 2 })
  })

  it('scrolls, types and goes to an address, and refuses what the native browser cannot do instead of faking it', async () => {
    const { c, picture, send } = await held()
    const { acks } = await send([
      { seq: 1, picture, input: { kind: 'scroll', x: 200, y: 150, deltaX: 0, deltaY: 240.4 } },
      { seq: 2, focus: 7, input: { kind: 'type', text: 'hello' } },
      { seq: 3, input: { kind: 'keys', type: 'down', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0 } },
      { seq: 4, input: { kind: 'keys', type: 'up', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0 } },
      { seq: 5, input: { kind: 'navigate', url: 'https://example.com/' } },
      { seq: 6, input: { kind: 'dialog', accept: true } }
    ])
    expect(acks.map((ack) => [ack.seq, ack.status, ack.reason])).toEqual([
      [1, 'applied', undefined], [2, 'applied', undefined], [3, 'applied', undefined], [4, 'applied', undefined],
      [5, 'applied', undefined], [6, 'refused', 'failed']
    ])
    expect(c.host.done).toEqual(['navigate tab-a https://example.com/'])
    expect(c.host.typed.map((entry) => entry.input)).toEqual([
      { kind: 'wheel', x: 0.5, y: 0.5, deltaX: 0, deltaY: 240 },
      { kind: 'text', text: 'hello' },
      { kind: 'key', key: 'Enter' }
    ])
    expect(c.host.typed[1]!.focus).toBe(7)
  })

  it('waits for its own picture capture instead of refusing the input as busy', async () => {
    const { c, picture, send } = await held()
    c.host.hold()
    await vi.waitFor(() => expect(c.host.gate.inFlight).toBe(1))
    const sending = send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(c.host.typed).toEqual([])
    c.host.gate.release!()
    expect((await sending).acks).toEqual([{ seq: 1, status: 'applied', focus: { kind: 'none', generation: 7 } }])
    expect(c.host.typed).toHaveLength(1)
  })

  it('answers applied for an input that loaded a new page, and page-changed (never not-held) when the page moved under it', async () => {
    const { c, phone, view, taken, picture, send } = await held()
    c.host.gate.navigates = true
    c.host.pages[0]!.picture = 'loaded'
    expect((await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks[0]).toMatchObject({ seq: 1, status: 'applied' })
    // A picture of the page it loaded; an input on it that the page leaves under it (a navigation mid-typing).
    await vi.waitFor(() => expect(view.pictures().some((entry) => (entry.header.event as { frame?: { pageKey?: string } }).frame?.pageKey === 'tab-a.4')).toBe(true))
    const fresh = view.pictures().at(-1)!.header.n as number
    c.host.gate.navigates = 'fails'
    const last = await send([{ seq: 2, picture: fresh, input: { kind: 'type', text: 'x' } }])
    expect(last.acks[0]).toMatchObject({ seq: 2, status: 'refused', reason: 'page-changed' })
    // The hold is still the device's.
    const renewed = await c.call('browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'renew', holdId: taken.hold.id } }, phone) as { hold?: { id: string } }
    expect(renewed.hold?.id).toBe(taken.hold.id)
  })

  it('answers applied for a tap a single-page app turned into a new page version while the tab stayed the person’s', async () => {
    const { c, picture, send } = await held()
    c.host.gate.inPage = true
    expect((await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks[0]).toMatchObject({ seq: 1, status: 'applied' })
    expect(c.host.typed).toHaveLength(1)
  })

  it('keeps where the keyboard went under the page version the input landed on', async () => {
    const { c, phone, picture, send } = await held()
    c.host.gate.navigates = true
    await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])
    c.host.hold()
    const { browser } = await c.call('browser.get', { botId: BOT, viewId: 'v1' }, phone) as { browser: Record<string, unknown> }
    expect(browser.focus).toEqual({ kind: 'text', generation: 107 })
    c.host.gate.release!()
  })

  it('needs the picture an input at a point was made on; keys and text go on the last picture this view was sent', async () => {
    const c = computer()
    const { send } = await held(c, { acks: false })
    // No picture: nothing at a point lands.
    const pointed = await send([
      { seq: 1, input: { kind: 'click', x: 10, y: 10 } },
      { seq: 2, input: { kind: 'scroll', x: 10, y: 10, deltaX: 0, deltaY: 100 } },
      { seq: 3, input: { kind: 'pointer', type: 'down', x: 10, y: 10, button: 'left', buttons: 1 } }
    ])
    expect(pointed.acks.map((ack) => ack.reason)).toEqual(['page-changed', 'page-changed', 'page-changed'])
    // Another device's view sees a newer page; this view was never sent it, so a key is not aimed at it.
    const laptop = liveView(c.device().link, { viewId: 'v2' })
    open.push(laptop)
    c.host.pages[0]!.documentVersion = 4
    c.host.pages[0]!.picture = 'newer'
    laptop.watch()
    await vi.waitFor(() => expect(laptop.pictures().some((entry) => (entry.header.event as { frame?: { pageKey?: string } }).frame?.pageKey === 'tab-a.4')).toBe(true))
    const key = await send([{ seq: 4, input: { kind: 'keys', type: 'down', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0 } }])
    expect(key.acks[0]).toMatchObject({ seq: 4, status: 'refused', reason: 'page-changed' })
    expect(c.host.typed).toEqual([])
  })

  it('keeps each view its own pictures, and forgets what it knew of a tab once it closed', async () => {
    const c = computer({ framesKept: 2 })
    const { picture, send } = await held(c, { acks: false })
    const laptop = liveView(c.device().link, { viewId: 'v2' })
    open.push(laptop)
    laptop.watch()
    for (const next of ['b', 'c', 'd']) {
      c.host.pages[0]!.picture = next
      await vi.waitFor(() => expect(laptop.pictures().at(-1)!.picture!.toString().startsWith(next)).toBe(true))
    }
    // The holder's picture is still the one its input names, whatever the other view was sent.
    expect((await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks[0]).toMatchObject({ status: 'applied' })
    const internals = c.views as unknown as { focused: Map<string, unknown>; viewports: Map<string, unknown> }
    expect(internals.focused.has('tab-a')).toBe(true)
    c.host.pages.splice(0, 1)
    await c.call('browser.get', { botId: BOT }, c.device())
    expect(internals.focused.has('tab-a')).toBe(false)
    expect(internals.viewports.has('tab-a')).toBe(false)
  })

  it('presses, drags and releases at the page’s pixels, as a long press that selects text', async () => {
    const { c, picture, send } = await held()
    const { acks } = await send([
      { seq: 1, picture, input: { kind: 'pointer', type: 'down', x: 100, y: 150, button: 'left', buttons: 1, clicks: 1 } },
      { seq: 2, picture, input: { kind: 'pointer', type: 'move', x: 200, y: 150, button: 'left', buttons: 1 } },
      { seq: 3, picture, input: { kind: 'pointer', type: 'up', x: 200, y: 150, button: 'left', buttons: 0 } }
    ])
    expect(acks.map((ack) => ack.status)).toEqual(['applied', 'applied', 'applied'])
    expect(c.host.typed.map((entry) => entry.input)).toEqual([
      { kind: 'pointer', type: 'down', x: 0.25, y: 0.5 },
      { kind: 'pointer', type: 'move', x: 0.5, y: 0.5 },
      { kind: 'pointer', type: 'up', x: 0.5, y: 0.5 }
    ])
  })

  it('sends no press for a hover, and lets go of a held button even when its release is refused', async () => {
    const { c, picture, send } = await held()
    const { acks } = await send([
      { seq: 1, picture, input: { kind: 'pointer', type: 'move', x: 50, y: 50, button: 'none', buttons: 0 } },
      { seq: 2, picture, input: { kind: 'pointer', type: 'down', x: 100, y: 150, button: 'left', buttons: 1, clicks: 1 } }
    ])
    expect(acks.map((ack) => ack.status)).toEqual(['applied', 'applied'])
    expect(c.host.typed.map((entry) => entry.input)).toEqual([{ kind: 'pointer', type: 'down', x: 0.25, y: 0.5 }])
    // The page moved on under the press: the release on the old picture is refused, and the button is let go anyway.
    c.host.pages[0]!.documentVersion = 4
    const up = await send([{ seq: 3, picture, input: { kind: 'pointer', type: 'up', x: 120, y: 150, button: 'left', buttons: 0 } }])
    expect(up.acks[0]).toMatchObject({ seq: 3, status: 'refused', reason: 'page-changed' })
    expect(c.host.typed.at(-1)).toEqual({ tabId: 'tab-a', version: 4, input: { kind: 'pointer', type: 'up', x: 0.25, y: 0.5 } })
  })

  it('refuses typing for a focus that moved on (focus-changed), and nothing is typed', async () => {
    const { c, send } = await held()
    c.host.pages[0]!.focus = { kind: 'password', generation: 8 }
    const { acks } = await send([{ seq: 1, focus: 7, input: { kind: 'type', text: 'secret' } }])
    expect(acks).toEqual([{ seq: 1, status: 'refused', reason: 'focus-changed', text: expect.any(String), focus: { kind: 'none', generation: 7 } }])
    expect(c.host.typed).toEqual([])
  })

  it('refuses input on a picture of a page that is gone (page-changed), and nothing lands', async () => {
    const { c, picture, send } = await held()
    c.host.pages[0]!.documentVersion = 4
    const { acks } = await send([{ seq: 1, picture, input: { kind: 'click', x: 10, y: 10 } }])
    expect(acks[0]).toMatchObject({ seq: 1, status: 'refused', reason: 'page-changed' })
    expect((await send([{ seq: 2, picture: 99_999, input: { kind: 'click', x: 10, y: 10 } }])).acks[0]).toMatchObject({ reason: 'page-changed' })
    expect(c.host.typed).toEqual([])
  })

  it('refuses another view’s take (held_elsewhere) unless forced; a forced take ends the first hold and its view hears why', async () => {
    const { c, phone, view, taken, send } = await held()
    const laptop = c.device()
    const other = await refusal(c.call('browser.hold', { botId: BOT, viewId: 'v2', request: { op: 'take' } }, laptop))
    expect(other).toMatchObject({ code: 'conflict', details: { reason: 'held_elsewhere' } })
    const forced = await c.call('browser.hold', { botId: BOT, viewId: 'v2', request: { op: 'take', force: true } }, laptop) as { hold: { id: string } }
    expect(forced.hold.id).not.toBe(taken.hold.id)
    await vi.waitFor(() => expect(view.updates().some((event) => event.holdEnded === 'taken')).toBe(true))
    expect((await send([{ seq: 1, input: { kind: 'type', text: 'x' } }]).catch((error) => error))).toMatchObject({ code: 'conflict', details: { reason: 'hold_ended' } })
    const renew = await refusal(c.call('browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'renew', holdId: taken.hold.id } }, phone))
    expect(renew.details).toMatchObject({ reason: 'hold_ended' })
  })

  it('ends as run out, not as taken by someone else, when the person’s message to the bot gives the tab back', async () => {
    const { c, view, send } = await held()
    c.host.controls.get('tab-a')!.handBackOwn()
    await vi.waitFor(() => expect(view.updates().some((event) => event.holdEnded === 'expired')).toBe(true))
    expect((await send([{ seq: 1, input: { kind: 'type', text: 'x' } }]).catch((error) => error))).toMatchObject({ code: 'conflict', details: { reason: 'hold_ended' } })
  })

  it('lets go of the first view’s pressed button, while that view still has the tab, before a forced take', async () => {
    const { c, picture, send } = await held()
    await send([{ seq: 1, picture, input: { kind: 'pointer', type: 'down', x: 100, y: 150, button: 'left', buttons: 1, clicks: 1 } }])
    const laptop = c.device()
    await c.call('browser.hold', { botId: BOT, viewId: 'v2', request: { op: 'take', force: true } }, laptop)
    // The release went in under the first view's control, before the second took over.
    expect(c.host.typed.at(-1)).toEqual({ tabId: 'tab-a', version: expect.any(Number), input: { kind: 'pointer', type: 'up', x: 0.25, y: 0.5 } })
    expect(c.host.typed.map((entry) => entry.input.kind === 'pointer' ? entry.input.type : entry.input.kind)).toEqual(['down', 'up'])
  })

  it('lets go of the first view’s button after the drag move it still has on its way, when another view forces a take', async () => {
    const { c, picture, send } = await held()
    await send([{ seq: 1, picture, input: { kind: 'pointer', type: 'down', x: 100, y: 150, button: 'left', buttons: 1, clicks: 1 } }])
    c.host.holdInput()
    const moving = send([{ seq: 2, picture, input: { kind: 'pointer', type: 'move', x: 200, y: 150, button: 'left', buttons: 1 } }])
    await vi.waitFor(() => expect(c.host.typing.inFlight).toBe(1))
    const laptop = c.device()
    const taking = c.call('browser.hold', { botId: BOT, viewId: 'v2', request: { op: 'take', force: true } }, laptop)
    await new Promise((resolve) => setTimeout(resolve, 20))
    c.host.typing.through!()
    await Promise.all([moving, taking])
    expect(c.host.typed.map((entry) => entry.input)).toEqual([
      { kind: 'pointer', type: 'down', x: 0.25, y: 0.5 },
      { kind: 'pointer', type: 'move', x: 0.5, y: 0.5 },
      { kind: 'pointer', type: 'up', x: 0.5, y: 0.5 }
    ])
  })

  it('lets go of a press still on its way when another view forces a take', async () => {
    const { c, picture, send } = await held()
    c.host.holdInput()
    const pressing = send([{ seq: 1, picture, input: { kind: 'pointer', type: 'down', x: 100, y: 150, button: 'left', buttons: 1, clicks: 1 } }])
    await vi.waitFor(() => expect(c.host.typing.inFlight).toBe(1))
    const laptop = c.device()
    const taking = c.call('browser.hold', { botId: BOT, viewId: 'v2', request: { op: 'take', force: true } }, laptop)
    await new Promise((resolve) => setTimeout(resolve, 20))
    c.host.typing.through!()
    await Promise.all([pressing, taking])
    expect(c.host.typed.map((entry) => entry.input.kind === 'pointer' ? entry.input.type : entry.input.kind)).toEqual(['down', 'up'])
  })

  it('keeps the hold when the phone restarts its view (keyboard, rotation): the new view types on with it, the old one’s leftovers apply once', async () => {
    const { c, phone, view, taken, picture, send } = await held()
    expect((await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks[0]).toMatchObject({ status: 'applied' })
    // The keyboard opens: rc.10 watches again from a new view, takes again (no force), and the old view gives back as it closes.
    const restarted = liveView(phone.link, { viewId: 'v2' })
    open.push(restarted)
    restarted.watch()
    await vi.waitFor(() => expect(restarted.pictures().length).toBeGreaterThan(0))
    const again = await c.call('browser.hold', { botId: BOT, viewId: 'v2', request: { op: 'take' } }, phone) as { hold: { id: string; lastSeq: number } }
    expect(again.hold).toMatchObject({ id: taken.hold.id, lastSeq: 1 })
    await c.call('browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'release', holdId: taken.hold.id } }, phone)
    expect(c.host.controls.get('tab-a')!.current.kind).toBe('human')
    view.close()
    // The old view's input still on its way is the same number: a duplicate, never applied twice.
    expect((await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks).toEqual([{ seq: 1, status: 'duplicate' }])
    // Typing from the new view lands, on the hold's id.
    const typed = await c.call('browser.send', { botId: BOT, viewId: 'v2', holdId: taken.hold.id, inputs: [{ seq: 2, focus: 7, input: { kind: 'type', text: 'hi' } }] }, phone) as { acks: Array<Record<string, unknown>> }
    expect(typed.acks[0]).toMatchObject({ seq: 2, status: 'applied' })
    expect(c.host.typed.map((entry) => entry.input)).toEqual([{ kind: 'click', x: 0.25, y: 0.5 }, { kind: 'text', text: 'hi' }])
    // Another device never carries it, even with its id.
    const laptop = c.device()
    expect(await refusal(c.call('browser.send', { botId: BOT, viewId: 'v2', holdId: taken.hold.id, inputs: [{ seq: 3, input: { kind: 'type', text: 'x' } }] }, laptop)))
      .toMatchObject({ code: 'conflict', details: { reason: 'hold_ended' } })
    expect(c.host.typed).toHaveLength(2)
  })

  it('keeps the hold when the phone watches again after its view stream dropped, and types on with it', async () => {
    const { c, phone, view, taken } = await held()
    view.close()
    const back = liveView(phone.link, { viewId: 'v3' })
    open.push(back)
    back.watch()
    await vi.waitFor(() => expect(back.pictures().length).toBeGreaterThan(0))
    const again = await c.call('browser.hold', { botId: BOT, viewId: 'v3', request: { op: 'take' } }, phone) as { hold: { id: string } }
    expect(again.hold.id).toBe(taken.hold.id)
    const typed = await c.call('browser.send', { botId: BOT, viewId: 'v3', holdId: again.hold.id, inputs: [{ seq: 1, focus: 7, input: { kind: 'type', text: 'ok' } }] }, phone) as { acks: Array<Record<string, unknown>> }
    expect(typed.acks[0]).toMatchObject({ status: 'applied' })
    expect(c.host.typed.map((entry) => entry.input)).toEqual([{ kind: 'text', text: 'ok' }])
  })

  it('refuses a stale hold: renew and send after release answer hold_ended, and the tab is the bot’s again', async () => {
    const { c, phone, taken, send } = await held()
    const renewed = await c.call('browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'renew', holdId: taken.hold.id } }, phone) as { hold: { id: string } }
    expect(renewed.hold.id).toBe(taken.hold.id)
    const released = await c.call('browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'release', holdId: taken.hold.id } }, phone) as { browser: Record<string, unknown> }
    expect(released.browser).toMatchObject({ holder: 'bot' })
    expect(c.host.controls.get('tab-a')!.current.kind).toBe('idle')
    for (const work of [
      c.call('browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'renew', holdId: taken.hold.id } }, phone),
      send([{ seq: 1, input: { kind: 'type', text: 'x' } }])
    ]) expect(await refusal(work)).toMatchObject({ code: 'conflict', details: { reason: 'hold_ended' } })
  })

  it('gives a run’s tab back to the run when the device loses Full, and on the device’s release', async () => {
    const c = computer()
    c.host.controls.observe('tab-a', 3).claim('run-1')
    const { phone } = await held(c)
    expect(c.host.controls.get('tab-a')!.current).toMatchObject({ kind: 'human', interrupted: 'run-1' })
    c.access.level = 'use'
    c.changed()
    expect(c.host.controls.get('tab-a')!.current).toMatchObject({ kind: 'agent', runId: 'run-1' })
    c.access.level = 'full'
    await c.call('browser.hold', { botId: BOT, viewId: 'v9', request: { op: 'take' } }, phone)
    // The device no longer reaches this computer.
    c.views.releaseNode(phone.node)
    expect(c.host.controls.get('tab-a')!.current).toMatchObject({ kind: 'agent', runId: 'run-1' })
  })

  it('closes one of the bot’s tabs from another device (#3170), never another bot’s, and opens none', async () => {
    const c = computer()
    c.host.pages.push({ ...c.host.pages[0]!, id: 'tab-b', title: 'B', url: 'https://example.org/b', picture: 'bbb' })
    const closed = await c.call('browser.tab', { botId: BOT, viewId: 'v1', request: { op: 'close', tabId: 'tab-b' } }, c.device()) as { browser: Record<string, unknown> }
    expect(c.host.done).toEqual(['close tab-b'])
    expect(closed.browser).toMatchObject({ tabs: [{ id: 'tab-a' }], tabOperations: ['show', 'close'] })
    expect(await refusal(c.call('browser.tab', { botId: BOT, viewId: 'v1', request: { op: 'close', tabId: 'tab-x' } }, c.device()))).toMatchObject({ code: 'conflict' })
    expect(await refusal(c.call('browser.tab', { botId: BOT, viewId: 'v1', request: { op: 'new' } }, c.device()))).toMatchObject({ code: 'conflict' })
    expect(c.host.done).toEqual(['close tab-b'])
  })

  it('shows another of the bot’s tabs only: never another bot’s', async () => {
    const c = computer()
    c.host.pages.push({ ...c.host.pages[0]!, id: 'tab-b', title: 'B', url: 'https://example.org/b', picture: 'bbb' })
    const shown = await c.call('browser.tab', { botId: BOT, viewId: 'v1', request: { op: 'show', tabId: 'tab-a' } }, c.device()) as { browser: Record<string, unknown> }
    expect(shown.browser).toMatchObject({ tabId: 'tab-a', tabs: [{ id: 'tab-a' }, { id: 'tab-b' }] })
    expect(await refusal(c.call('browser.tab', { botId: BOT, viewId: 'v1', request: { op: 'show', tabId: 'tab-x' } }, c.device()))).toMatchObject({ code: 'conflict' })
  })

  it('resumes an agent ask under the device’s hold, refuses stale/other/view-only callers, and keeps the ask open on hand-back without Resume', async () => {
    const c = computer()
    const control = c.host.controls.observe('tab-a', 3)
    control.claim('run-1')
    control.ask('run-1', 'Solve the captcha')
    const askId = control.openAsk!.askId
    const phone = c.device()
    const other = c.device()

    // Full device sees the ask and hostAsks; view-only device does not.
    const seen = await c.call('browser.get', { botId: BOT, viewId: 'v1' }, phone) as { browser: Record<string, unknown> }
    expect(seen.browser.ask).toEqual({ tabId: 'tab-a', requestId: askId })
    expect(seen.browser.hostAsks).toEqual([{ requestId: askId, tabId: 'tab-a', reason: 'Solve the captcha' }])
    c.access.level = 'use'
    const viewOnly = await c.call('browser.get', { botId: BOT, viewId: 'v2' }, other) as { browser: Record<string, unknown> }
    expect(viewOnly.browser.ask).toBeUndefined()
    expect(viewOnly.browser.hostAsks).toBeUndefined()
    expect(await refusal(c.call('browser.resume', { botId: BOT, viewId: 'v2', holdId: 'hold_1', requestId: askId }, other))).toMatchObject({ code: 'forbidden' })
    c.access.level = 'full'

    // Resume without holding is refused with hold_ended.
    expect(await refusal(c.call('browser.resume', { botId: BOT, viewId: 'v1', holdId: 'hold_1', requestId: askId }, phone)))
      .toMatchObject({ code: 'conflict', details: { reason: 'hold_ended' } })

    // Take control and hand back without Resume: the ask stays open.
    const taken1 = await c.call('browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'take' } }, phone) as { hold: { id: string } }
    await c.call('browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'release', holdId: taken1.hold.id } }, phone)
    expect(control.current).toMatchObject({ kind: 'asked', runId: 'run-1', askId })

    // Take control again; another device or a wrong ask id is refused.
    const taken2 = await c.call('browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'take' } }, phone) as { hold: { id: string } }
    expect(await refusal(c.call('browser.resume', { botId: BOT, viewId: 'v1', holdId: taken2.hold.id, requestId: askId }, other)))
      .toMatchObject({ code: 'conflict', details: { reason: 'hold_ended' } })
    expect(await refusal(c.call('browser.resume', { botId: BOT, viewId: 'v1', holdId: taken2.hold.id, requestId: 'ask_wrong' }, phone)))
      .toMatchObject({ code: 'conflict', details: { reason: 'stale_ask' } })

    // Valid Resume clears the ask and keeps the hold; second Resume fails stale_ask; hand-back wakes the agent.
    const resumed = await c.call('browser.resume', { botId: BOT, viewId: 'v1', holdId: taken2.hold.id, requestId: askId }, phone) as { browser: Record<string, unknown> }
    expect(resumed.browser.holder).toBe('this-view')
    expect(resumed.browser.ask).toBeUndefined()
    expect(resumed.browser.hostAsks).toBeUndefined()
    expect(await refusal(c.call('browser.resume', { botId: BOT, viewId: 'v1', holdId: taken2.hold.id, requestId: askId }, phone)))
      .toMatchObject({ code: 'conflict', details: { reason: 'stale_ask' } })
    await c.call('browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'release', holdId: taken2.hold.id } }, phone)
    expect(control.current).toMatchObject({ kind: 'agent', runId: 'run-1' })
  })

  it('applies a phone’s page size only while that phone holds control, and restores desktop layout on release, lost hold, or takeover (Option C)', async () => {
    const c = computer()
    const phoneA = c.device()
    const phoneB = c.device()
    const viewA = liveView(phoneA.link, { viewId: 'va' })
    const viewB = liveView(phoneB.link, { viewId: 'vb' })
    open.push(viewA, viewB)

    // Watching alone never changes the page size.
    viewA.watch({ page: { width: 390, height: 700, scale: 3 } })
    await vi.waitFor(() => expect(viewA.answers()).toHaveLength(1))
    expect(c.host.pageSizes).toEqual([])

    // Phone A takes control -> clamped to maxScale 2.
    const heldA = await c.call('browser.hold', { botId: BOT, viewId: 'va', request: { op: 'take' } }, phoneA) as { hold: { id: string } }
    expect(c.host.pageSizes).toEqual([{ threadId: 'home', tabId: 'tab-a', page: { width: 390, height: 700, scale: 2 } }])

    // Phone B watching with a different size changes nothing.
    viewB.watch({ page: { width: 412, height: 915, scale: 2 } })
    await vi.waitFor(() => expect(viewB.answers()).toHaveLength(1))
    expect(c.host.pageSizes).toHaveLength(1)

    // Phone A rotating while holding updates the page size.
    viewA.watch({ page: { width: 700, height: 390, scale: 2 } })
    await vi.waitFor(() => expect(c.host.pageSizes).toHaveLength(2))
    expect(c.host.pageSizes.at(-1)).toEqual({ threadId: 'home', tabId: 'tab-a', page: { width: 700, height: 390, scale: 2 } })

    // Phone B force-takes over -> switches to Phone B's size without flashing null.
    const heldB = await c.call('browser.hold', { botId: BOT, viewId: 'vb', request: { op: 'take', force: true } }, phoneB) as { hold: { id: string } }
    await vi.waitFor(() => expect(c.host.pageSizes.at(-1)).toEqual({ threadId: 'home', tabId: 'tab-a', page: { width: 412, height: 915, scale: 2 } }))

    // Phone B hands back -> desktop layout restored (null).
    await c.call('browser.hold', { botId: BOT, viewId: 'vb', request: { op: 'release', holdId: heldB.hold.id } }, phoneB)
    expect(c.host.pageSizes.at(-1)).toEqual({ threadId: 'home', tabId: 'tab-a', page: null })

    // Lost hold (desktop takes over) -> desktop layout restored (null).
    await c.call('browser.hold', { botId: BOT, viewId: 'va', request: { op: 'take' } }, phoneA)
    expect(c.host.pageSizes.at(-1)).toEqual({ threadId: 'home', tabId: 'tab-a', page: { width: 700, height: 390, scale: 2 } })
    const control = c.host.controls.get('tab-a')!
    const desktop = new AbortController()
    control.takeOver(desktop.signal, control.current.epoch)
    await vi.waitFor(() => expect(c.host.pageSizes.at(-1)).toEqual({ threadId: 'home', tabId: 'tab-a', page: null }))
    expect(heldA.hold.id).not.toBe(heldB.hold.id)
    control.handBack(desktop.signal, control.current.epoch)

    // Re-watching without `page` clears the held view's requested page and restores desktop layout.
    const heldA2 = await c.call('browser.hold', { botId: BOT, viewId: 'va', request: { op: 'take' } }, phoneA) as { hold: { id: string } }
    expect(c.host.pageSizes.at(-1)).toEqual({ threadId: 'home', tabId: 'tab-a', page: { width: 700, height: 390, scale: 2 } })
    viewA.watch({ page: undefined })
    await vi.waitFor(() => expect(c.host.pageSizes.at(-1)).toEqual({ threadId: 'home', tabId: 'tab-a', page: null }))

    // Closing a held tab drops page tracking without sending a failing setPageSize(null) to the closed tab.
    viewA.watch({ page: { width: 390, height: 700, scale: 2 } })
    await vi.waitFor(() => expect(c.host.pageSizes.at(-1)).toEqual({ threadId: 'home', tabId: 'tab-a', page: { width: 390, height: 700, scale: 2 } }))
    const callsBeforeClose = c.host.pageSizes.length
    c.host.pages.splice(0, 1)
    c.host.controls.reconcile(c.host.pages)
    await vi.waitFor(() => expect(c.host.controls.get('tab-a')).toBeUndefined())
    expect(c.host.pageSizes.length).toBe(callsBeforeClose)

    // Ending a view clears its remembered page size.
    viewA.close()
    await vi.waitFor(() => expect(c.views.viewCount).toBe(1))
    expect(heldA2.hold.id).toBeTruthy()
  })

  it('retries after stale_document and empty_frame without reporting the browser unresponsive', async () => {
    const c = computer()
    const origCapture = c.host.source.capture
    const errors = [
      new BrowserHostTransportError('stale_document', 'The page changed while it was captured'),
      new BrowserHostTransportError('empty_frame', 'Captured frame is empty')
    ]
    c.host.source.capture = async (threadId, tabId, signal) => {
      const next = errors.shift()
      if (next) throw next
      return origCapture(threadId, tabId, signal)
    }
    const view = liveView(c.device().link)
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1), { timeout: 3000 })
    expect(errors).toEqual([])
    expect(view.updates().some((event) => typeof event.stalled === 'string')).toBe(false)
  })
})
