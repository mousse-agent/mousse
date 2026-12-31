import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { app, BrowserWindow, type MenuItemConstructorOptions, type WebContents } from 'electron'
import { NativeTabs } from '../../../src/main/browser/NativeTabs'
import { NativeBrowserHost, type NativeBrowserCaller } from '../../../src/main/browser/NativeBrowserHost'
import type { NativeBrowserEvent } from '../../../src/shared/nativeBrowser'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

// What a person does on a page: using it, picking an element for the chat, pasting from the menu, and pressing a page
// that someone else controls.
runWithoutGpu({ app, BrowserWindow })
app.setPath('userData', process.env.TEST_BROWSER_HOME!)

const PAGE = `<title>Links</title><style>body{margin:0}a,button,p,input{box-sizing:border-box;display:block;margin:0;height:40px;width:200px}</style>
<a id="link" href="/next">Next</a><button id="buy" onclick="window.pressed = true">Buy now</button><p id="words">Some words</p><input id="field">`

const until = async (check: () => unknown, what: string) => {
  const deadline = Date.now() + 5000
  while (!await check()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

app.whenReady().then(async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`

  const main = new BrowserWindow({ show: false, width: 800, height: 600 })
  await main.loadURL('about:blank')
  const events: NativeBrowserEvent[] = []
  main.webContents.send = ((channel: string, event: NativeBrowserEvent) => {
    if (channel === 'browser:event') events.push(event)
  }) as typeof main.webContents.send
  let menu: MenuItemConstructorOptions[] | undefined
  const uses: string[] = []
  let registry!: NativeTabs
  const host = new NativeBrowserHost({
    window: () => main,
    profileOf: () => 'p1',
    thread: async (_sender, id) => ({ id }),
    createTabs: (tabEvents) => (registry = new NativeTabs(tabEvents)),
    control: async (_profileId, { op, tabId }) => { if (op === 'used') uses.push(tabId!); return {} },
    desktop: { showMenu: (template) => { menu = template }, openExternal: () => {}, copyText: () => {}, copyPicture: async () => {} }
  })
  const me = { sender: main.webContents, senderFrame: main.webContents.mainFrame } as NativeBrowserCaller
  const press = (page: WebContents, x: number, y: number, button: 'left' | 'right' = 'left') => {
    page.sendInputEvent({ type: 'mouseMove', x, y })
    page.sendInputEvent({ type: 'mouseDown', x, y, button, clickCount: 1 })
    page.sendInputEvent({ type: 'mouseUp', x, y, button, clickCount: 1 })
  }
  /** Presses until something came of it: a page drawn just now may not take input yet. */
  const pressUntil = async (act: () => void, check: () => unknown, what: string) => {
    let next = 0
    await until(() => {
      if (check()) return true
      if (Date.now() > next) { act(); next = Date.now() + 500 }
      return check()
    }, what)
  }
  /** Whether the picker's sheet lies over the button. */
  const picker = (page: WebContents) => page.executeJavaScript("document.elementFromPoint(10, 50).id !== 'buy'")
  const choose = (label: string) => {
    const row = menu?.find((item) => item.label === label)
    assert.ok(row, `${label} in ${menu?.map((item) => item.label).join(', ')}`)
    ;(row.click as () => void)()
  }

  const first = (await host.open(me, 'one')).selectedId!
  const page = registry.contents(first)
  host.navigate(me, 'one', first, origin + '/')
  host.place(me, { threadId: 'one', bounds: { x: 0, y: 0, width: 400, height: 300 } })
  main.showInactive()
  await once(page, 'did-finish-load')

  // The toolbar, and a person's first press or key on a page, tell the service they use it, once. Reading on doesn't, nor
  // does what Mousse sends.
  assert.deepEqual(uses.splice(0), [first])
  const spot = { x: 10, y: 90 }
  for (const input of [{ kind: 'click', ...spot }, { kind: 'key', key: 'Tab' }] as const) await registry.input(first, registry.documentVersion(first), input)
  page.sendInputEvent({ type: 'mouseWheel', ...spot, deltaX: 0, deltaY: -40 })
  page.sendInputEvent({ type: 'keyDown', keyCode: 'PageDown' })
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.deepEqual(uses, [])
  await pressUntil(() => press(page, spot.x, spot.y), () => uses.length, 'the first press')
  press(page, spot.x, spot.y)
  page.sendInputEvent({ type: 'keyDown', keyCode: 'a' })
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.deepEqual(uses, [first])
  const again = once(page, 'did-finish-load')
  page.reload()
  await again
  await pressUntil(() => page.sendInputEvent({ type: 'keyDown', keyCode: 'a' }), () => uses.length > 1, 'a key on the next page')
  assert.deepEqual(uses, [first, first])

  // Picking: the page never gets the click.
  events.length = 0
  let picking = true
  const pick = host.pick(me, 'one', first, true).then(() => { picking = false })
  // One press only: a second would land on the page once the pick is over.
  await until(() => picker(page), 'the picker')
  // The page can reach the sheet, but what its scripts send is not the person's.
  await page.executeJavaScript(`{
    const sheet = document.elementFromPoint(10, 50)
    for (const type of ['mousemove', 'click', 'contextmenu']) sheet.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: 10, clientY: 90 }))
    sheet.click()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  }`)
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.equal(picking, true)
  assert.deepEqual(events, [])
  press(page, 10, 50)
  await until(() => !picking, 'the pick')
  await pick
  assert.equal(events.filter((event) => event.kind === 'chat').length, 1)
  assert.match((events[0] as { text: string }).text, /#buy/)
  assert.equal(await page.executeJavaScript('window.pressed === undefined'), true)

  // A menu acts on the page it was opened on, never on the one that took its place.
  let pasted = 0
  page.paste = () => { pasted += 1 }
  const fieldMenu = async () => {
    menu = undefined
    await pressUntil(() => press(page, 10, 130, 'right'), () => menu?.some((item) => item.label === 'Paste'), 'the menu of a field')
  }
  await fieldMenu()
  choose('Paste')
  await until(() => pasted === 1, 'the paste')
  await fieldMenu()
  const changedPage = { kind: 'notice', threadId: 'one', tone: 'error', message: 'The page changed. Try again.' }
  const loaded = once(page, 'did-finish-load')
  page.reload()
  await loaded
  events.length = 0
  choose('Paste')
  await until(() => events.length, 'the refused paste')
  assert.deepEqual(events, [changedPage])
  assert.equal(pasted, 1)

  // Someone else's tab: presses reach neither the page nor a menu; the window is told, so it can say who has it.
  const asked = { linkURL: '', mediaType: 'none', selectionText: '', editFlags: {}, x: 10, y: 50 }
  const ask = () => { menu = undefined; page.emit('context-menu', {}, asked) }
  let epoch = 0
  const hold = (holder: 'agent' | 'idle') => host.background.control!('p1', { tabId: first, epoch: ++epoch, holder })
  ask()
  assert.ok(menu, 'a free tab has a menu')
  hold('agent')
  ask()
  assert.equal(menu, undefined)
  const shield = main.contentView.children.map((view) => (view as { webContents?: WebContents }).webContents).find((contents) => contents && contents !== page && contents !== main.webContents)
  assert.ok(shield)
  events.length = 0
  await pressUntil(() => press(shield, 10, 50), () => events.length > 0, 'the blocked press')
  assert.deepEqual(events[0], { kind: 'blocked', threadId: 'one', tabId: first })

  server.close()
  host.dispose()
  main.destroy()
  app.exit(0)
}).catch((error) => {
  console.error(error)
  app.exit(1)
})
