import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { app, BrowserWindow, nativeImage, type MenuItemConstructorOptions, type WebContents } from 'electron'
import { NativeTabs } from '../../../src/main/browser/NativeTabs'
import { NativeBrowserHost, type NativeBrowserCaller } from '../../../src/main/browser/NativeBrowserHost'
import type { NativeBrowserEvent } from '../../../src/shared/nativeBrowser'
import { AGENT_TABS_MAX } from '../../../src/shared/browserHostTransport'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

// What a person does on a page: links into tabs, the right-click menu, picking an element, and pressing a page that
// someone else controls.
runWithoutGpu({ app, BrowserWindow })
if (process.platform === 'linux') app.commandLine.appendSwitch('ozone-platform', 'headless')
app.setPath('userData', process.env.TEST_BROWSER_HOME!)

const ICON = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const PAGE = `<title>Links</title><link rel="icon" href="/icon.png"><style>body{margin:0}a,button,p,input{box-sizing:border-box;display:block;margin:0;height:40px;width:200px}</style>
<a id="link" href="/next">Next</a><button id="buy" onclick="window.pressed = true">Buy now</button><p id="words">Some words</p><input id="field">`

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
  const uses: string[] = []
  let registry!: NativeTabs
  const host = new NativeBrowserHost({
    window: () => main,
    profileOf: () => 'p1',
    thread: async (_sender, id) => ({ id }),
    createTabs: (tabEvents) => (registry = new NativeTabs(tabEvents)),
    control: async (_profileId, { op, tabId }) => { if (op === 'used') uses.push(tabId!); return {} },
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
  /** Whether the picker's sheet lies over the button. */
  const picker = (page: WebContents) => page.executeJavaScript("document.elementFromPoint(10, 50).id !== 'buy'")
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
  assert.match(added.text, /`button` element on .*#buy.*\n> Buy now$/)
  const size = nativeImage.createFromBuffer(Buffer.from(added.picture!.data)).getSize()
  // The picture has the screen's own pixels, so a scaled screen gives a larger one.
  const scale = await nested.executeJavaScript('devicePixelRatio') as number
  assert.deepEqual([size.width, size.height], [Math.round(200 * scale), Math.round(40 * scale)])

  // Picking: the page never gets the click, and works again afterwards. Escape ends it with nothing.
  events.length = 0
  let picking = true
  const pick = host.pick(me, 'one', child, true).then(() => { picking = false })
  // One press only: a second would land on the page once the pick is over.
  await until(() => picker(nested), 'the picker')
  // The page can reach the sheet, but what its scripts send is not the person's.
  await nested.executeJavaScript(`{
    const sheet = document.elementFromPoint(10, 50)
    for (const type of ['mousemove', 'click', 'contextmenu']) sheet.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: 10, clientY: 90 }))
    sheet.click()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  }`)
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.equal(picking, true)
  assert.deepEqual(events, [])
  press(nested, 10, 50)
  await until(() => !picking, 'the pick')
  await pick
  assert.equal(events.filter((event) => event.kind === 'chat').length, 1)
  assert.match((events[0] as { text: string }).text, /#buy/)
  assert.equal(await nested.executeJavaScript('window.pressed === undefined'), true)
  await pressUntil(() => press(nested, 10, 50), () => nested.executeJavaScript('window.pressed === true'), 'the page after a pick')
  events.length = 0
  picking = true
  const ended = host.pick(me, 'one', child, true).then(() => { picking = false })
  await pressUntil(() => nested.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' }), () => !picking, 'Escape')
  await ended
  assert.deepEqual(events, [])

  // An open dialog takes the mouse from everything outside it; the pick works there, and never lets a click through in a
  // component's own tree either.
  for (const [where, inside] of [['document.body', 'document'], ['host.attachShadow({ mode: "open" })', 'document.getElementById("host").shadowRoot']]) {
    await nested.executeJavaScript(`{
      const host = document.body.appendChild(Object.assign(document.createElement('div'), { id: 'host' }))
      const dialog = ${where}.appendChild(document.createElement('dialog'))
      dialog.id = 'ask'
      dialog.style.cssText = 'margin:0;border:0;padding:0;transform:translate(0,0);overflow:hidden;inset:0 auto auto 0'
      dialog.innerHTML = '<button id="yes" onclick="window.agreed = true" style="width:100px;height:60px">Agree</button>'
      dialog.showModal()
    }`)
    events.length = 0
    picking = true
    const inDialog = host.pick(me, 'one', child, true).then(() => { picking = false })
    await until(() => nested.executeJavaScript(`!!${inside}.querySelector('#ask > [popover]')`), 'the picker in the dialog')
    press(nested, 20, 20)
    await until(() => !picking, 'the pick in the dialog')
    await inDialog
    // A component's insides have no selector to name them by.
    if (inside === 'document') assert.match((events[0] as { text: string }).text, /#yes.*\n> Agree$/)
    else assert.deepEqual(events, [])
    assert.equal(await nested.executeJavaScript('window.agreed === undefined'), true)
    await nested.executeJavaScript(`${inside}.querySelector('#ask').close(); document.getElementById('host').remove(); document.querySelector('#ask')?.remove()`)
  }
  events.length = 0

  // A pick from the menu ends when its tab leaves the screen.
  menu = undefined
  await pressUntil(() => press(nested, 10, 50, 'right'), () => menu, 'the menu before a pick')
  choose('Pick an element for chat…')
  await until(() => picker(nested), 'the pick from the menu')
  host.select(me, 'one', first)
  host.select(me, 'one', child)
  await until(async () => !await picker(nested), 'the end of the pick')
  assert.deepEqual(events, [])

  // A menu acts on the page it was opened on, never on the one that took its place.
  let pasted = 0
  nested.paste = () => { pasted += 1 }
  const fieldMenu = async () => {
    menu = undefined
    await pressUntil(() => press(nested, 10, 130, 'right'), () => menu?.some((item) => item.label === 'Paste'), 'the menu of a field')
  }
  await fieldMenu()
  choose('Paste')
  await until(() => pasted === 1, 'the paste')
  await fieldMenu()
  const changedPage = { kind: 'notice', threadId: 'one', tone: 'error', message: 'The page changed. Try again.' }
  const reload = async () => {
    const loaded = once(nested, 'did-finish-load')
    nested.reload()
    await loaded
  }
  await reload()
  for (const label of ['Paste', 'Add this element to chat', 'Add page screenshot to chat']) {
    events.length = 0
    choose(label)
    await until(() => events.length, label)
    assert.deepEqual(events, [changedPage])
  }
  assert.equal(pasted, 1)
  menu = undefined
  await pressUntil(() => press(nested, 300, 200, 'right'), () => menu?.some((item) => item.label === 'Reload'), 'the menu of the page')
  await reload()
  events.length = 0
  choose('Reload')
  await until(() => events.length, 'Reload')
  assert.deepEqual(events, [changedPage])

  // A picture still being taken when the page changes, or when someone else takes the tab, goes nowhere.
  let epoch = 0
  const hold = (tabId: string, holder: 'agent' | 'idle') => host.background.control!('p1', { tabId, epoch: ++epoch, holder })
  const picture = registry.picture.bind(registry)
  for (const label of ['Add this element to chat', 'Add page screenshot to chat']) {
    for (const [meanwhile, expected] of [[reload, [changedPage]], [async () => hold(child, 'agent'), []], [async () => { hold(child, 'agent'); hold(child, 'idle') }, [changedPage]]] as const) {
      menu = undefined
      await pressUntil(() => press(nested, 10, 50, 'right'), () => menu, 'the menu before a picture')
      events.length = 0
      let taken = false
      registry.picture = async (...args) => {
        const data = await picture(...args)
        await meanwhile()
        taken = true
        return data
      }
      choose(label)
      await until(() => taken, 'the picture')
      await new Promise((resolve) => setImmediate(resolve))
      assert.deepEqual(events, expected)
      registry.picture = picture
      hold(child, 'idle')
    }
  }

  // Someone else's tab: presses reach neither the page nor a menu; the window is told, so it can say who has it.
  const asked = { linkURL: '', mediaType: 'none', selectionText: '', editFlags: {}, x: 10, y: 50 }
  const ask = () => { menu = undefined; nested.emit('context-menu', {}, asked) }
  ask()
  assert.ok(menu, 'a free tab has a menu')
  hold(child, 'agent')
  ask()
  assert.equal(menu, undefined)
  const shield = main.contentView.children.map((view) => (view as { webContents?: WebContents }).webContents).find((contents) => contents && contents !== nested && contents !== main.webContents)
  assert.ok(shield)
  events.length = 0
  await pressUntil(() => press(shield, 10, 50), () => events.length > 0, 'the blocked press')
  assert.deepEqual(events[0], { kind: 'blocked', threadId: 'one', tabId: child })
  hold(child, 'idle')

  // Pages an agent works on stop at its cap; a person's own browsing goes on.
  host.select(me, 'one', first)
  while (count() < AGENT_TABS_MAX + 4) {
    const had = count()
    await page.executeJavaScript(`window.open('${origin}/'); true`, true)
    await until(() => count() === had + 1, 'a tab past the agent cap')
    host.select(me, 'one', first)
  }
  host.place(me, null)
  const full = count()
  assert.equal(await page.executeJavaScript(`window.open('${origin}/') === null`, true), true)
  assert.equal(count(), full)

  // A tab that an agent's page opened in front of the person still counts as the agent's, until the person takes it.
  const held = (await host.open(me, 'two')).selectedId!
  const site = registry.contents(held)
  host.place(me, { threadId: 'two', bounds: { x: 0, y: 0, width: 400, height: 300 } })
  const shown = once(site, 'did-finish-load')
  host.navigate(me, 'two', held, origin + '/')
  await shown
  hold(held, 'agent')
  const pages = () => host.state(me, 'two').tabs.length - 1
  await site.executeJavaScript(`window.open('${origin}/'); true`, true)
  await until(() => pages() === 1, 'the tab of a held page')
  const front = host.state(me, 'two').selectedId!
  assert.notEqual(front, held)
  const popup = registry.contents(front)
  await until(() => popup.getURL() === origin + '/' && !popup.isLoading(), 'the page of that tab')
  for (let index = 0; index < AGENT_TABS_MAX + 2; index++) {
    // On screen each time: only there could it pass for the person's browsing.
    host.select(me, 'two', front)
    await popup.executeJavaScript(`window.open('${origin}/'); true`, true)
  }
  assert.equal(pages(), AGENT_TABS_MAX)
  host.select(me, 'two', front)
  const { lease } = (host as unknown as { surface: { lease: string } }).surface
  host.background.control!('p1', { tabId: front, epoch: ++epoch, holder: 'person', lease })
  await popup.executeJavaScript(`window.open('${origin}/'); true`, true)
  assert.equal(pages(), AGENT_TABS_MAX + 1)
  // Free again it is still the page's, until the person uses it through Mousse's own menu.
  hold(front, 'idle')
  host.select(me, 'two', front)
  await popup.executeJavaScript(`window.open('${origin}/'); true`, true)
  assert.equal(pages(), AGENT_TABS_MAX + 1)
  popup.emit('context-menu', {}, { ...asked, linkURL: origin + '/next' })
  choose('Open link in new tab')
  await until(() => pages() === AGENT_TABS_MAX + 2, 'the link the person opened')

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
