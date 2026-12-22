import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { app, BrowserWindow, nativeImage, type MenuItemConstructorOptions, type WebContents } from 'electron'
import { NativeTabs } from '../../../src/main/browser/NativeTabs'
import { AGENT_TABS_PER_THREAD, NativeBrowserHost, type NativeBrowserCaller } from '../../../src/main/browser/NativeBrowserHost'
import type { NativeBrowserEvent } from '../../../src/shared/nativeBrowser'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

// What a person does on a page: links into tabs, the right-click menu, picking an element, and pressing a page that
// someone else controls.
runWithoutGpu({ app, BrowserWindow })
if (process.platform === 'linux' && process.env.DISPLAY) app.commandLine.appendSwitch('ozone-platform', 'x11')
app.setPath('userData', process.env.TEST_BROWSER_HOME!)

const ICON = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const PAGE = `<title>Links</title><link rel="icon" href="/icon.png"><style>body{margin:0}a,button,p{display:block;margin:0;height:40px;width:200px}</style>
<a id="link" href="/next">Next</a><button id="buy" onclick="window.pressed = true">Buy now</button><p id="words">Some words</p>`

const until = async (check: () => unknown, what: string) => {
  const deadline = Date.now() + 5000
  while (!await check()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

app.whenReady().then(async () => {
  const server = createServer((request, response) => {
    if (request.url === '/icon.png') return void response.writeHead(200, { 'Content-Type': 'image/png' }).end(Buffer.from(ICON, 'base64'))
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
  const copied: string[] = []
  let registry!: NativeTabs
  const host = new NativeBrowserHost({
    window: () => main,
    profileOf: () => 'p1',
    thread: async () => ({ id: 'one' }),
    createTabs: (tabEvents) => (registry = new NativeTabs(tabEvents)),
    desktop: { showMenu: (template) => { menu = template }, openExternal: () => {}, copyText: (text) => { copied.push(text) }, copyPicture: async () => {} }
  })
  const me = { sender: main.webContents, senderFrame: main.webContents.mainFrame } as NativeBrowserCaller
  const state = () => host.state(me, 'one')
  const press = (page: WebContents, x: number, y: number, button: 'left' | 'middle' | 'right' = 'left') => {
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
  const choose = (label: string) => {
    const row = menu?.find((item) => item.label === label)
    assert.ok(row, `${label} in ${menu?.map((item) => item.label).join(', ')}`)
    ;(row.click as () => void)()
  }

  const first = (await host.open(me, 'one')).selectedId!
  const last = (await host.open(me, 'one')).selectedId!
  host.select(me, 'one', first)
  const page = registry.contents(first)
  host.navigate(me, 'one', first, origin + '/')
  host.place(me, { threadId: 'one', bounds: { x: 0, y: 0, width: 400, height: 300 } })
  main.showInactive()
  await once(page, 'did-finish-load')

  // The site's icon goes to the window's list alone: the one others read holds only plain facts.
  await until(() => state().tabs[0]?.icon, 'the icon')
  assert.equal(state().tabs[0]!.icon, `data:image/png;base64,${ICON}`)

  // A middle click opens a tab behind, from a first tab and from one that a link opened.
  const count = () => state().tabs.length
  await pressUntil(() => press(page, 10, 10, 'middle'), () => count() > 2, 'a tab from a middle click')
  const child = state().tabs.at(-1)!.id
  assert.equal(state().selectedId, first)
  host.select(me, 'one', child)
  const nested = registry.contents(child)
  await until(() => nested.getURL() === origin + '/next' && !nested.isLoading(), 'the opened page')
  const before = count()
  await pressUntil(() => press(nested, 10, 10, 'middle'), () => count() > before, 'a tab from an opened tab')

  // The menu of a link opens it behind, or gives its address.
  await pressUntil(() => press(nested, 10, 10, 'right'), () => menu, 'the menu')
  const listed = count()
  choose('Open link in new tab')
  await until(() => count() === listed + 1, 'the link from the menu')
  assert.equal(state().selectedId, child)
  choose('Copy link address')
  assert.deepEqual(copied, [origin + '/next'])

  // The element under the pointer goes to the chat with its name, its selector and a picture of it alone.
  menu = undefined
  await pressUntil(() => press(nested, 10, 50, 'right'), () => menu, 'the menu of a button')
  choose('Add this element to chat')
  await until(() => events.some((event) => event.kind === 'chat'), 'the element')
  const added = events.find((event) => event.kind === 'chat')!
  assert.match(added.text, /`button` element “Buy now”.*#buy/)
  const size = nativeImage.createFromBuffer(Buffer.from(added.picture!.data)).getSize()
  assert.deepEqual([size.width, size.height], [200, 40])

  // Picking: the page never gets the click, and works again afterwards. Escape ends it with nothing.
  events.length = 0
  let picking = true
  const pick = host.pick(me, 'one', child, true).then(() => { picking = false })
  // One press only: a second would land on the page once the pick is over.
  await until(() => nested.executeJavaScript("document.elementFromPoint(10, 50).id !== 'buy'"), 'the picker')
  press(nested, 10, 50)
  await until(() => !picking, 'the pick')
  await pick
  assert.equal(events.filter((event) => event.kind === 'chat').length, 1)
  assert.equal(await nested.executeJavaScript('window.pressed === undefined'), true)
  await pressUntil(() => press(nested, 10, 50), () => nested.executeJavaScript('window.pressed === true'), 'the page after a pick')
  events.length = 0
  picking = true
  const ended = host.pick(me, 'one', child, true).then(() => { picking = false })
  await pressUntil(() => nested.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' }), () => !picking, 'Escape')
  await ended
  assert.deepEqual(events, [])

  // Someone else's tab: presses reach neither the page nor a menu; the window is told, so it can say who has it.
  registry.setLocked(child, true)
  const shield = main.contentView.children.map((view) => (view as { webContents?: WebContents }).webContents).find((contents) => contents && contents !== nested && contents !== main.webContents)
  assert.ok(shield)
  await pressUntil(() => press(shield, 10, 50), () => events.length > 0, 'the blocked press')
  assert.deepEqual(events[0], { kind: 'blocked', threadId: 'one', tabId: child })
  registry.setLocked(child, false)

  // Pages an agent works on stop at its cap; a person's own browsing goes on.
  host.select(me, 'one', first)
  while (count() < AGENT_TABS_PER_THREAD + 4) {
    const had = count()
    await page.executeJavaScript(`window.open('${origin}/'); true`, true)
    await until(() => count() === had + 1, 'a tab past the agent cap')
    host.select(me, 'one', first)
  }
  host.place(me, null)
  const full = count()
  assert.equal(await page.executeJavaScript(`window.open('${origin}/') === null`, true), true)
  assert.equal(count(), full)

  // Closing a tab shows the one beside it.
  host.select(me, 'one', last)
  const order = state().tabs.map((tab) => tab.id)
  assert.equal(host.close(me, 'one', last).selectedId, order[order.indexOf(last) + 1])

  server.close()
  host.dispose()
  main.destroy()
  app.exit(0)
}).catch((error) => {
  console.error(error)
  app.exit(1)
})
