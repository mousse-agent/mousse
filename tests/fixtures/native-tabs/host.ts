import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { app, BaseWindow, BrowserWindow, type WebContents } from 'electron'
import { NativeTabs } from '../../../src/main/browser/NativeTabs'
import { NativeBrowserHost, type NativeBrowserCaller } from '../../../src/main/browser/NativeBrowserHost'
import type { BrowserThreadFacts, NativeBrowserState } from '../../../src/shared/nativeBrowser'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

runWithoutGpu({ app, BrowserWindow })
if (process.platform === 'linux') app.commandLine.appendSwitch('ozone-platform', 'headless')
app.setPath('userData', process.env.TEST_BROWSER_HOME!)

// What the service says of each thread (`threads.get`); `ownerBot` is the bot whose own thread it is.
const threads: Record<string, BrowserThreadFacts & { startedByBot?: unknown }> = {
  one: { id: 'one' },
  two: { id: 'two' },
  botHome: { id: 'botHome', botOwned: true, ownerBot: { botId: 'bot-a' } },
  botRun: { id: 'botRun', botOwned: true, ownerBot: { botId: 'bot-a' } },
  botOther: { id: 'botOther', botOwned: true, ownerBot: { botId: 'bot-b' } },
  deletedBot: { id: 'deletedBot', botOwned: true },
  botStarted: { id: 'botStarted', startedByBot: { botId: 'bot-a' } },
  archived: { id: 'archived', archivedAt: '2026-01-01T00:00:00Z' }
}
let serviceDown = false

async function site() {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
    const path = request.url ?? '/'
    response.end(path === '/signin' ? '<title>Sign in</title>' : path === '/two' ? '<title>Two</title>'
      : path === '/links' ? '<title>Links</title><a id="front" target="_blank" href="/two" style="display:block;font-size:40px">front</a><a id="behind" target="_blank" href="/signin" style="display:block;font-size:40px">behind</a>'
      : '<title>Home</title><input id="draft">')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return { origin: `http://127.0.0.1:${address.port}`, server }
}

const until = async (check: () => boolean, what: string) => {
  const deadline = Date.now() + 5000
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

app.whenReady().then(async () => {
  const main = new BrowserWindow({ show: false, width: 800, height: 600 })
  const pill = new BrowserWindow({ show: false, width: 200, height: 100 })
  await Promise.all([main.loadURL('about:blank'), pill.loadURL('about:blank')])
  let profile: string | null = null
  let registry: NativeTabs | undefined
  const host = new NativeBrowserHost({
    window: () => main,
    profileOf: (senderId) => (senderId === main.webContents.id || senderId === pill.webContents.id ? profile : null),
    thread: async (_sender, threadId) => {
      if (serviceDown) throw new Error('The service is not connected')
      return threads[threadId] ?? null
    },
    createTabs: (events) => (registry = new NativeTabs(events))
  })
  const pushed: NativeBrowserState[] = []
  const send = main.webContents.send.bind(main.webContents)
  main.webContents.send = ((channel: string, state: NativeBrowserState) => {
    if (channel === 'browser:changed') pushed.push(state)
    else send(channel, state)
  }) as typeof main.webContents.send
  const caller = (contents: WebContents): NativeBrowserCaller => ({ sender: contents, senderFrame: contents.mainFrame } as NativeBrowserCaller)
  const me = caller(main.webContents)
  const mounted = () => main.contentView.children.filter((view) => 'webContents' in view).map((view) => (view as { webContents: WebContents }).webContents)
  const latest = (threadId: string) => [...pushed].reverse().find((state) => state.threadId === threadId)

  // Unbound windows, the pill, subframes and threads that have no browser here are refused.
  assert.throws(() => host.state(me, 'one'), /profile/)
  profile = 'p1'
  assert.throws(() => host.state(caller(pill.webContents), 'one'), /Mousse window/)
  assert.throws(() => host.state({ sender: main.webContents, senderFrame: null } as NativeBrowserCaller, 'one'), /Mousse window/)
  await assert.rejects(host.open(me, 'nod_01234567890123456789012345:one'), /another computer/)
  await assert.rejects(host.open(me, 'deletedBot'), /not on this computer/)
  await assert.rejects(host.open(me, 'archived'), /archived/)
  await assert.rejects(host.open(me, 'missing'), /not found/)
  await assert.rejects(async () => host.background.captureFrame(
    { threadId: 'one', tabId: 'missing' },
    { profileId: 'p1', requestId: 'missing-tab', signal: new AbortController().signal }
  ), { code: 'unauthorized_thread' })
  assert.equal(registry, undefined)

  const first = (await host.open(me, 'one')).selectedId!
  const opened = await host.open(me, 'one')
  const second = opened.selectedId!
  assert.deepEqual(opened.tabs.map((tab) => tab.id), [first, second])
  assert.deepEqual(host.state(me, 'two').tabs, [])
  // Another thread's tab is not reachable by naming it.
  assert.throws(() => host.select(me, 'two', first), /not in this thread/)
  assert.throws(() => host.navigate(me, 'two', first, 'https://example.invalid/'), /not in this thread/)
  assert.throws(() => host.close(me, 'two', first), /not in this thread/)
  assert.equal(host.select(me, 'one', first).selectedId, first)

  // Only web pages load, from the panel and from the page itself.
  const { origin, server } = await site()
  for (const url of ['file:///etc/hosts', 'javascript:alert(1)', 'data:text/html,x', 'about:blank']) {
    assert.throws(() => host.navigate(me, 'one', first, url), /web addresses/)
  }
  host.navigate(me, 'one', first, origin + '/')
  await until(() => latest('one')?.tabs.find((tab) => tab.id === first)?.title === 'Home' && !latest('one')!.tabs[0].loading, 'the first page')
  const page = registry!.contents(first)
  // A page gets no site permission it asks for.
  assert.equal(await page.executeJavaScript("navigator.permissions.query({ name: 'geolocation' }).then((status) => status.state)"), 'denied')
  await page.executeJavaScript("location.href = 'file:///etc/hosts'; true")
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(page.getURL(), origin + '/')

  // The panel shows the selected tab over its viewport; hiding and showing again keeps the live document.
  host.place(me, { threadId: 'one', bounds: { x: 0, y: 40, width: 400, height: 300 } })
  assert.deepEqual(mounted(), [page])
  await page.executeJavaScript("draft.value = 'kept'; true")
  host.place(me, null)
  assert.deepEqual(mounted(), [])
  host.place(me, { threadId: 'one', bounds: { x: 0, y: 40, width: 400, height: 300 } })
  assert.deepEqual(mounted(), [page])
  assert.equal(await page.executeJavaScript('draft.value'), 'kept')
  main.showInactive()
  main.hide()
  assert.deepEqual(mounted(), [])
  main.showInactive()
  assert.deepEqual(mounted(), [page])
  host.select(me, 'one', second)
  assert.deepEqual(mounted(), [registry!.contents(second)])
  host.select(me, 'one', first)

  // Local PiP mounts the original native WebContentsView directly (zero captures, zero extra windows),
  // follows an explicit agent target without changing panel selection, ignores mismatched clears, and survives hide/show.
  const windowCountBeforePip = BaseWindow.getAllWindows().length
  let captureCalls = 0
  const originalCapture = registry!.capture.bind(registry!)
  registry!.capture = async (...args) => { captureCalls += 1; return originalCapture(...args) }
  const secondPage = registry!.contents(second)
  await secondPage.loadURL(origin + '/')
  await until(() => !secondPage.isLoading(), 'the second tab page')
  await secondPage.executeJavaScript("draft.value = 'agent-edit'; true")
  // Opening a tab in the background leaves the panel's selection on `first`.
  const bgTab = await host.background.openTab(
    { threadId: 'one', session: { kind: 'thread' }, openedBy: 'agent', url: origin + '/two' },
    { profileId: 'p1', requestId: 'bg-open', signal: new AbortController().signal }
  )
  assert.equal(host.state(me, 'one').selectedId, first)
  assert.deepEqual(mounted(), [page])
  // Only PiP placement accepts an explicit tabId, and never another thread's tab.
  assert.throws(() => host.place(me, { threadId: 'one', kind: 'panel', tabId: second, bounds: { x: 0, y: 0, width: 200, height: 150 } }), /picture-in-picture/)
  assert.throws(() => host.place(me, { threadId: 'two', kind: 'pip', tabId: second, bounds: { x: 0, y: 0, width: 200, height: 150 } }), /not in this thread/)
  // Collapse panel, then mount agent target `second` in PiP: selection stays on `first`.
  host.place(me, { clear: 'panel' })
  assert.deepEqual(mounted(), [])
  assert.equal(registry!.mountOf(first)?.kind, 'hidden')
  const pipBounds = { x: 460, y: 50, width: 320, height: 200 }
  host.place(me, { threadId: 'one', kind: 'pip', tabId: second, bounds: pipBounds })
  assert.deepEqual(mounted(), [secondPage])
  assert.equal(registry!.mountOf(second)?.kind, 'pip')
  assert.deepEqual(registry!.mountOf(second)?.kind !== 'hidden' ? registry!.mountOf(second)!.bounds : null, pipBounds)
  assert.equal(host.state(me, 'one').selectedId, first)
  assert.equal(main.isFocused(), false)
  // A stale panel clear while PiP is active is a no-op.
  host.place(me, { clear: 'panel' })
  assert.deepEqual(mounted(), [secondPage])
  // Resize updates bounds in place on the same native view.
  const resizedBounds = { x: 300, y: 50, width: 280, height: 180 }
  host.place(me, { threadId: 'one', kind: 'pip', tabId: second, bounds: resizedBounds })
  assert.deepEqual(registry!.mountOf(second)?.kind !== 'hidden' ? registry!.mountOf(second)!.bounds : null, resizedBounds)
  // Hide and show restores the PiP mount.
  main.hide()
  assert.deepEqual(mounted(), [])
  main.showInactive()
  assert.deepEqual(mounted(), [secondPage])
  assert.equal(registry!.mountOf(second)?.kind, 'pip')
  // Reopening panel moves `first` back while a late PiP clear is a no-op; `second` keeps its edits.
  host.place(me, { threadId: 'one', kind: 'panel', bounds: { x: 0, y: 40, width: 400, height: 300 } })
  host.place(me, { clear: 'pip' })
  assert.deepEqual(mounted(), [page])
  assert.equal(registry!.mountOf(first)?.kind, 'panel')
  assert.equal(await page.executeJavaScript('draft.value'), 'kept')
  assert.equal(await secondPage.executeJavaScript('draft.value'), 'agent-edit')
  // Same-tab panel -> pip -> panel roundtrip preserves the live document and edits.
  host.place(me, { threadId: 'one', kind: 'pip', bounds: pipBounds })
  assert.deepEqual(mounted(), [page])
  assert.equal(registry!.mountOf(first)?.kind, 'pip')
  host.place(me, { threadId: 'one', kind: 'panel', bounds: { x: 0, y: 40, width: 400, height: 300 } })
  assert.deepEqual(mounted(), [page])
  assert.equal(registry!.mountOf(first)?.kind, 'panel')
  assert.equal(await page.executeJavaScript('draft.value'), 'kept')
  // Closing a tab shown in PiP releases it and clears placed state so show does not resurrect it.
  host.place(me, { threadId: 'one', kind: 'pip', tabId: bgTab.id, bounds: pipBounds })
  assert.deepEqual(mounted(), [registry!.contents(bgTab.id)])
  const bgClosed = once(registry!.contents(bgTab.id), 'destroyed')
  host.close(me, 'one', bgTab.id)
  await bgClosed
  assert.deepEqual(mounted(), [])
  main.hide()
  main.showInactive()
  assert.deepEqual(mounted(), [])
  // Restore panel placement for the checks that follow.
  assert.equal(captureCalls, 0)
  assert.equal(BaseWindow.getAllWindows().length, windowCountBeforePip)
  registry!.capture = originalCapture
  host.place(me, { threadId: 'one', bounds: { x: 0, y: 40, width: 400, height: 300 } })
  assert.deepEqual(mounted(), [page])

  // History.
  host.navigate(me, 'one', first, origin + '/two')
  await until(() => page.getURL() === origin + '/two' && !page.isLoading(), 'the second page')
  host.history(me, 'one', first, 'back')
  await until(() => page.getURL() === origin + '/' && !page.isLoading(), 'going back')
  assert.throws(() => host.history(me, 'one', first, 'devtools'), /Invalid/)

  // A sign-in window takes the opener's place in the panel and gives it back when it closes itself.
  await page.executeJavaScript(`window.child = window.open('${origin}/signin'); true`, true)
  await until(() => latest('one')?.tabs.length === 3, 'the sign-in tab')
  const child = latest('one')!.selectedId!
  assert.equal(latest('one')!.tabs.find((tab) => tab.id === child)?.openerId, first)
  const popup = registry!.contents(child)
  assert.deepEqual(mounted(), [popup])
  if (popup.isLoadingMainFrame()) await once(popup, 'did-finish-load')
  await popup.executeJavaScript('window.close(); true')
  await until(() => latest('one')?.tabs.length === 2, 'the sign-in tab to close')
  assert.equal(latest('one')!.selectedId, first)
  assert.deepEqual(mounted(), [page])

  // A profile switch takes the page off the window; it stays live for its own profile.
  profile = null
  host.profileChanging(main.webContents.id)
  assert.deepEqual(mounted(), [])
  profile = 'p2'
  assert.equal(host.state(me, 'one').profileId, 'p2')
  assert.deepEqual(host.state(me, 'one').tabs, [])
  assert.throws(() => host.select(me, 'one', first), /not in this thread/)
  assert.equal(page.isDestroyed(), false)
  profile = 'p1'
  assert.equal(host.state(me, 'one').tabs.length, 2)

  // A reload of the window's page takes the tab off until the new page places it again.
  host.place(me, { threadId: 'one', bounds: { x: 0, y: 40, width: 400, height: 300 } })
  assert.deepEqual(mounted(), [page])
  await page.executeJavaScript("draft.value = 'across reload'; true")
  const reloaded = once(main.webContents, 'did-finish-load')
  main.webContents.reload()
  await reloaded
  assert.deepEqual(mounted(), [])
  assert.equal(await page.executeJavaScript('draft.value'), 'across reload')

  // A bot's own threads share its session; another bot's and a thread a bot started for the person have their own.
  const botHome = (await host.open(me, 'botHome')).selectedId!
  const botRun = (await host.open(me, 'botRun')).selectedId!
  const botOther = (await host.open(me, 'botOther')).selectedId!
  const started = (await host.open(me, 'botStarted')).selectedId!
  const sessionOf = (id: string) => registry!.contents(id).session
  assert.equal(sessionOf(botHome), sessionOf(botRun))
  assert.notEqual(sessionOf(botHome), sessionOf(botOther))
  assert.notEqual(sessionOf(started), sessionOf(botHome))
  assert.notEqual(sessionOf(started), sessionOf(first))
  host.background.target?.('p1', 'botRun', botRun, 'botHome')
  assert.equal(host.state(me, 'botHome').agentTarget?.tabId, botRun)
  assert.equal(host.state(me, 'botHome').selectedId, botHome)
  host.background.target?.('p1', 'botRun', botOther, 'botHome')
  assert.equal(host.state(me, 'botHome').agentTarget?.tabId, botRun)
  // The shared session reaches no other thread's tab.
  assert.deepEqual(host.state(me, 'botRun').tabs.map((tab) => tab.id), [botRun])
  assert.throws(() => host.select(me, 'botRun', botHome), /not in this thread/)
  assert.throws(() => host.navigate(me, 'botRun', botHome, origin + '/'), /not in this thread/)
  assert.throws(() => host.history(me, 'botRun', botHome, 'reload'), /not in this thread/)
  assert.throws(() => host.close(me, 'botRun', botHome), /not in this thread/)
  host.place(me, { threadId: 'botRun', bounds: { x: 0, y: 40, width: 400, height: 300 } })
  assert.deepEqual(mounted(), [registry!.contents(botRun)])
  host.place(me, null)

  // A window never lists a bot's own threads and hears each change of one as a removal: the tabs stay while the service
  // still has the thread, and while the service cannot answer.
  host.threadRemoved('p1', 'botHome')
  host.threadList('p1', [threads.one, threads.two, threads.botStarted])
  await new Promise(resolve => setImmediate(resolve))
  serviceDown = true
  delete threads.botOther
  host.threadRemoved('p1', 'botOther')
  await new Promise(resolve => setImmediate(resolve))
  serviceDown = false
  for (const id of ['botHome', 'botRun', 'botOther', 'botStarted']) assert.equal(host.state(me, id).tabs.length, 1, id)
  // Archiving one bot thread closes its tabs alone; the bot's other thread keeps its page in the same session.
  const runClosed = once(registry!.contents(botRun), 'destroyed')
  host.threadArchived('p1', 'botRun')
  await runClosed
  assert.deepEqual(host.state(me, 'botRun').tabs, [])
  assert.equal(host.state(me, 'botHome').agentTarget, undefined)
  assert.equal(host.state(me, 'botHome').selectedId, botHome)
  assert.equal(registry!.contents(botHome).isDestroyed(), false)
  // A thread the service no longer has closes once it says so.
  host.threadRemoved('p1', 'botOther')
  await until(() => host.state(me, 'botOther').tabs.length === 0, 'the removed bot thread to close')
  assert.equal(host.state(me, 'botHome').tabs.length, 1)

  // Closing a tab ends its document.
  const closed = once(page, 'destroyed')
  assert.deepEqual(host.close(me, 'one', first).tabs.map((tab) => tab.id), [second])
  await closed
  const other = (await host.open(me, 'two')).selectedId!
  host.threadRemoved('p2', 'one')
  assert.equal(host.state(me, 'one').selectedId, second)
  host.threadList('p1', [threads.two, { ...threads.one, archivedAt: '2026-01-01' }])
  assert.deepEqual(host.state(me, 'one').tabs, [])
  assert.equal(host.state(me, 'two').selectedId, other)
  assert.equal(host.state(me, 'botHome').tabs.length, 1)
  // The first read has already seen a live thread when the real deletion arrives.
  host.threadRemoved('p1', 'two')
  delete threads.two
  host.threadRemoved('p1', 'two')
  await until(() => host.state(me, 'two').tabs.length === 0, 'the removed thread to close')

  // A link a bot's page opens in a new tab: a tab of the same bot thread, in the bot's own session, in front of the
  // panel; a Ctrl+click opens it behind, and the page on screen stays.
  const before = host.state(me, 'botHome').tabs.map((tab) => tab.id)
  const links = registry!.contents(botHome)
  const linksLoaded = once(links, 'did-finish-load')
  host.navigate(me, 'botHome', botHome, origin + '/links')
  await linksLoaded
  host.place(me, { threadId: 'botHome', bounds: { x: 0, y: 40, width: 400, height: 300 } })
  await links.executeJavaScript(`document.getElementById('front').click()`, true)
  await until(() => host.state(me, 'botHome').tabs.length === before.length + 1, 'the page to open a tab')
  const front = host.state(me, 'botHome').tabs.map((tab) => tab.id).find((id) => !before.includes(id))!
  assert.equal(host.state(me, 'botHome').selectedId, front)
  assert.equal(registry!.contents(front).session, links.session)
  host.select(me, 'botHome', botHome)
  const point = await links.executeJavaScript(`(() => { const r = document.getElementById('behind').getBoundingClientRect(); return { x: Math.round(r.x + 5), y: Math.round(r.y + r.height / 2) } })()`) as { x: number; y: number }
  // A page shown just now drops input for a few milliseconds, so the one click waits until the page sees the mouse.
  await links.executeJavaScript("window.addEventListener('mousemove', () => { document.title = 'awake' }, { once: true }); 0")
  await until(() => {
    links.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y })
    return links.getTitle() === 'awake'
  }, 'the shown page to take input')
  links.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button: 'left', clickCount: 1, modifiers: ['control'] })
  links.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button: 'left', clickCount: 1, modifiers: ['control'] })
  await until(() => host.state(me, 'botHome').tabs.length === before.length + 2, 'the page to open a tab behind')
  const behind = host.state(me, 'botHome').tabs.map((tab) => tab.id).find((id) => !before.includes(id) && id !== front)!
  assert.equal(host.state(me, 'botHome').selectedId, botHome)
  assert.equal(registry!.contents(behind).session, links.session)
  host.place(me, null)
  server.close()
  host.dispose()
  main.destroy()
  pill.destroy()
  app.exit(0)
}).catch((error) => {
  console.error(error)
  app.exit(1)
})
