/**
 * A page's dropdown in a browser without a window, on real Chromium. Chromium draws no list there: a press on a
 * `<select>` shows nothing in the picture, so the person could not choose. Now a person's press (or Space, F4,
 * Alt+arrow) on a dropdown answers with its list, read from the page, and their `pick` chooses as a choice in
 * the page does (the page hears `input` and `change`).
 *
 * Inputs listed: a press on a dropdown (options in groups, a disabled one, a hidden one, the chosen one); a pick;
 * a pick of what is chosen already (no events); a pick whose label no longer matches (refused, nothing changes);
 * a pick with no list open; a pick the page answers with an alert; Tab, Enter and the arrows after a pick or a press (Chromium's own list, never drawn,
 * must not take them); a page that keeps Chromium's list from opening (it hears no Escape); Space on a focused dropdown; a press on a list box (`multiple`), on a disabled
 * dropdown, on a text field and with Shift held (no list); a dropdown in a frame of the same site (its box is
 * where the picture shows it).
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BrowserHumanInput, BrowserHumanInputResult, BrowserObservation, BrowserPictureSpot, BrowserSessionRecord } from '../src/shared/browser/types'
import { BROWSER_MODIFIERS } from '../src/shared/browser/types'
import { createInProcessBroker, ensureManagedChrome, workerRequest } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
const PROFILE = 'profile_select'

const FRAME = `<!doctype html><body style="margin:0"><select id="inner" style="position:absolute;left:10px;top:10px;width:120px;height:24px">
  <option>Red</option><option>Blue</option></select>
<script>inner.addEventListener('change', () => { parent.document.getElementById('heard').textContent += ' frame=' + inner.value })</script></body>`

const PAGE = `<!doctype html><body style="margin:0;font:14px sans-serif">
<select id="fruit" style="position:absolute;left:20px;top:20px;width:200px;height:30px">
  <option value="">Choose…</option>
  <optgroup label="Sweet"><option value="apple">Apple</option><option value="banana" disabled>Banana</option></optgroup>
  <optgroup label="Sour"><option value="lemon">  Lemon
    tart </option><option value="lime" hidden>Lime</option></optgroup>
  <option value="kiwi" label="Kiwi fruit">kiwi</option>
</select>
<select id="many" multiple style="position:absolute;left:20px;top:80px;width:200px;height:60px"><option>One</option><option>Two</option></select>
<select id="off" disabled style="position:absolute;left:20px;top:160px;width:200px;height:30px"><option>Off</option></select>
<input id="text" style="position:absolute;left:20px;top:210px;width:200px;height:30px">
<iframe src="/frame" style="position:absolute;left:300px;top:100px;width:300px;height:150px;border:5px solid #000;padding:7px"></iframe>
<select id="own" style="position:absolute;left:20px;top:260px;width:200px;height:30px"><option>Mine</option><option>Yours</option></select>
<select id="loud" style="position:absolute;left:300px;top:20px;width:200px;height:30px"><option>Quiet</option><option>Loud</option></select>
<div id="heard" style="position:absolute;left:20px;top:300px">heard:</div>
<script>
  for (const type of ['input', 'change']) fruit.addEventListener(type, (event) => { heard.textContent += ' ' + type + (event.isTrusted ? '' : '(script)') + '=' + fruit.value })
  // A page that draws its own list keeps Chromium's from opening, and focuses the dropdown itself.
  own.addEventListener('mousedown', (event) => { event.preventDefault(); own.focus() })
  loud.addEventListener('input', () => alert('You chose ' + loud.value))
  loud.addEventListener('change', () => { heard.textContent += ' loud=' + loud.value })
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') heard.textContent += ' escape' }, true)
</script></body>`

let server: Server
let origin = ''

beforeAll(async () => {
  server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end(request.url === '/frame' ? FRAME : PAGE)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

async function heldPage() {
  const { broker } = await createInProcessBroker()
  const ok = async <T>(method: Parameters<typeof workerRequest>[1], params: Record<string, unknown>): Promise<T> => {
    const result = await broker.call(workerRequest(PROFILE, method, params))
    expect(result.ok, `${method}: ${JSON.stringify(result.error)}`).toBe(true)
    return result.result as T
  }
  const { session, observation } = await ok<{ session: BrowserSessionRecord; observation: BrowserObservation }>('session.open', { url: `${origin}/` })
  const tabId = observation.tabId
  const { controlLeaseId } = await ok<{ controlLeaseId: string }>('control.take', { sessionId: session.id, owner: 'human' })
  /** One input of the person's, made on a picture of the tab as it is now. */
  const send = async (input: BrowserHumanInput): Promise<BrowserHumanInputResult> => {
    const { spot } = await ok<{ spot?: BrowserPictureSpot }>('frame', { sessionId: session.id, tabId })
    const { results } = await ok<{ results: BrowserHumanInputResult[] }>('human.input', { sessionId: session.id, controlLeaseId, tabId, inputs: [{ input, spot }] })
    return results[0]!
  }
  const press = (x: number, y: number, modifiers = 0) => send({ kind: 'pointer', type: 'down', x, y, button: 'left', buttons: 1, clicks: 1, ...(modifiers ? { modifiers } : {}) })
  const lift = (x: number, y: number) => send({ kind: 'pointer', type: 'up', x, y, button: 'left', buttons: 0, clicks: 1 })
  const click = async (x: number, y: number) => {
    const down = await press(x, y)
    await lift(x, y)
    return down
  }
  /** What the page shows: the dropdown's chosen option, and the events it heard. */
  const page = async () => {
    const seen = await ok<BrowserObservation>('observe', { sessionId: session.id, tabId })
    const heardElement = seen.elements.find((element) => element.role !== 'combobox' && element.role !== 'listbox' && `${element.name ?? ''} ${element.text ?? ''}`.includes('heard:'))
    const text = seen.elements.flatMap((element) => [element.name, element.text]).filter(Boolean).join(' | ')
    const heardSource = heardElement ? `${heardElement.name ?? ''} ${heardElement.text ?? ''}` : text
    return { heard: /heard:[^|]*/.exec(heardSource)?.[0].trim() ?? '', text }
  }
  return { send, press, lift, click, page, close: () => broker.close() }
}

describe.skipIf(!chrome.ok)('a page\'s dropdown in a browser without a window', () => {
  it('a press on a dropdown answers with its list, and the person\'s pick chooses as a choice in the page does', async () => {
    const browser = await heldPage()
    try {
      const opened = await browser.click(60, 35)
      expect(opened.applied).toBe(true)
      const picker = opened.applied ? opened.picker : undefined
      expect(picker).toBeDefined()
      expect(picker!.box).toEqual({ x: 20, y: 20, width: 200, height: 30 })
      expect(picker!.selected).toBe(0)
      // Every visible option, in order, by its index among all; groups and a disabled option as the page has them.
      expect(picker!.options).toEqual([
        { index: 0, label: 'Choose…' },
        { index: 1, label: 'Apple', group: 'Sweet' },
        { index: 2, label: 'Banana', group: 'Sweet', disabled: true },
        { index: 3, label: 'Lemon tart', group: 'Sour' },
        { index: 5, label: 'Kiwi fruit' }
      ])

      expect(await browser.send({ kind: 'pick', index: 3, label: 'Lemon tart' })).toMatchObject({ applied: true })
      expect((await browser.page()).heard).toBe('heard: input(script)=lemon change(script)=lemon')

      // The list read last is used once: a second pick has none open.
      expect(await browser.send({ kind: 'pick', index: 1, label: 'Apple' })).toMatchObject({ applied: false, code: 'page_changed' })

      // Opened again, it says what is chosen now; picking that again changes nothing and the page hears nothing.
      const again = await browser.click(60, 35)
      expect(again.applied && again.picker?.selected).toBe(3)
      expect(await browser.send({ kind: 'pick', index: 3, label: 'Lemon tart' })).toMatchObject({ applied: true })
      expect((await browser.page()).heard).toBe('heard: input(script)=lemon change(script)=lemon')

      // A pick that names another option than the list showed (the page changed it meanwhile) is refused.
      await browser.click(60, 35)
      expect(await browser.send({ kind: 'pick', index: 1, label: 'Banana' })).toMatchObject({ applied: false, code: 'page_changed' })
      await browser.click(60, 35)
      expect(await browser.send({ kind: 'pick', index: 2, label: 'Banana' })).toMatchObject({ applied: false, code: 'page_changed' })
      expect((await browser.page()).heard).toBe('heard: input(script)=lemon change(script)=lemon')
    } finally {
      await browser.close()
    }
  }, 60_000)

  it('after a pick or a press, the keys are the page\'s: Tab, Enter and the arrows never reach a list nobody sees, and the page hears no Escape', async () => {
    const browser = await heldPage()
    const keyPress = async (key: string, code: string, keyCode: number) => {
      expect((await browser.send({ kind: 'keys', type: 'down', key, code, keyCode, modifiers: 0, ...(key === 'Enter' ? { text: '\r' } : {}) })).applied).toBe(true)
      await browser.send({ kind: 'keys', type: 'up', key, code, keyCode, modifiers: 0 })
    }
    try {
      // Picked, then Enter and Tab: the choice stays (Chromium's own list, left open, would choose what it had lit).
      await browser.click(60, 35)
      expect(await browser.send({ kind: 'pick', index: 3, label: 'Lemon tart' })).toMatchObject({ applied: true })
      await keyPress('Enter', 'Enter', 13)
      await browser.click(60, 35)
      expect(await browser.send({ kind: 'pick', index: 1, label: 'Apple' })).toMatchObject({ applied: true })
      await keyPress('Tab', 'Tab', 9)
      expect((await browser.page()).heard).toBe('heard: input(script)=lemon change(script)=lemon input(script)=apple change(script)=apple')
      // Opened and left without a choice: an arrow on the focused dropdown changes it at once, as on a closed one
      // (past the disabled Banana).
      await browser.click(60, 35)
      await keyPress('ArrowDown', 'ArrowDown', 40)
      expect((await browser.page()).heard).toBe('heard: input(script)=lemon change(script)=lemon input(script)=apple change(script)=apple input=lemon change=lemon')
      // A page that keeps Chromium's list from opening still gets the drawn list, and hears no Escape it did not get.
      const own = await browser.click(60, 275)
      expect(own.applied && own.picker?.options.map((option) => option.label)).toEqual(['Mine', 'Yours'])
      expect((await browser.page()).heard).not.toContain('escape')
    } finally {
      await browser.close()
    }
  }, 60_000)

  it('a pick the page answers with a dialog is applied, and the page goes on once the dialog is answered', async () => {
    const browser = await heldPage()
    try {
      await browser.click(360, 35)
      expect(await browser.send({ kind: 'pick', index: 1, label: 'Loud' })).toMatchObject({ applied: true })
      expect(await browser.send({ kind: 'dialog', accept: true })).toMatchObject({ applied: true })
      await expect.poll(async () => (await browser.page()).heard, { timeout: 5_000 }).toBe('heard: loud=Loud')
    } finally {
      await browser.close()
    }
  }, 60_000)

  it('Space, F4 and Alt with an arrow on a focused dropdown open its list; the arrows alone and other keys do not', async () => {
    const browser = await heldPage()
    try {
      await browser.click(60, 35)
      const key = (key: string, code: string, keyCode: number, modifiers = 0) => browser.send({ kind: 'keys', type: 'down', key, code, keyCode, modifiers, ...(key === ' ' ? { text: ' ' } : {}) })
      const up = (key: string, code: string, keyCode: number) => browser.send({ kind: 'keys', type: 'up', key, code, keyCode, modifiers: 0 })
      for (const [name, code, keyCode, modifiers] of [[' ', 'Space', 32, 0], ['F4', 'F4', 115, 0], ['ArrowDown', 'ArrowDown', 40, BROWSER_MODIFIERS.alt]] as const) {
        const down = await key(name, code, keyCode, modifiers)
        await up(name, code, keyCode)
        expect(down.applied && down.picker?.box, name).toEqual({ x: 20, y: 20, width: 200, height: 30 })
      }
      const arrow = await key('ArrowDown', 'ArrowDown', 40)
      await up('ArrowDown', 'ArrowDown', 40)
      expect(arrow.applied && arrow.picker).toBeUndefined()
    } finally {
      await browser.close()
    }
  }, 60_000)

  it('a press on a list box, a disabled dropdown or a text field, or with Shift held, opens no list', async () => {
    const browser = await heldPage()
    try {
      for (const [what, x, y, modifiers] of [['list box', 60, 95, 0], ['disabled dropdown', 60, 175, 0], ['text field', 60, 225, 0], ['Shift', 60, 35, BROWSER_MODIFIERS.shift]] as const) {
        const down = await browser.press(x, y, modifiers)
        await browser.lift(x, y)
        expect(down.applied, what).toBe(true)
        expect(down.applied && down.picker, what).toBeUndefined()
      }
    } finally {
      await browser.close()
    }
  }, 60_000)

  it('a dropdown in a frame of the same site opens its list where the picture shows it, and the pick reaches it', async () => {
    const browser = await heldPage()
    try {
      // The frame's content starts at 300 + 5 (border) + 7 (padding) across, 100 + 5 + 7 down; its dropdown at 10, 10 inside.
      const opened = await browser.click(312 + 40, 112 + 20)
      const picker = opened.applied ? opened.picker : undefined
      expect(picker?.box).toEqual({ x: 322, y: 122, width: 120, height: 24 })
      expect(picker?.options.map((option) => option.label)).toEqual(['Red', 'Blue'])
      expect(await browser.send({ kind: 'pick', index: 1, label: 'Blue' })).toMatchObject({ applied: true })
      expect((await browser.page()).heard).toBe('heard: frame=Blue')
    } finally {
      await browser.close()
    }
  }, 60_000)
})
