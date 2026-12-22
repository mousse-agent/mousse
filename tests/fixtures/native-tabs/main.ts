import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { app, BaseWindow, BrowserWindow } from 'electron'
import { NativeTabs } from '../../../src/main/browser/NativeTabs'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

runWithoutGpu({ app, BrowserWindow })
// Drawn without any display on Linux: a hidden window is never drawn on Wayland, and nothing reaches the desktop.
if (process.platform === 'linux') app.commandLine.appendSwitch('ozone-platform', 'headless')
app.setPath('userData', process.env.TEST_BROWSER_HOME!)
app.whenReady().then(async () => {
  const opened: string[] = []
  const openers: string[] = []
  const tabs = new NativeTabs({
    popup: (opener, child) => {
      openers.push(opener)
      opened.push(child)
    }
  })
  // Two of one bot's own threads: one session, each its own tabs.
  const owner = { profileId: 'one', threadId: 'bot-home', session: { kind: 'bot', botId: 'shared' } } as const
  const a = tabs.open(owner)
  const b = tabs.open({ ...owner, threadId: 'bot-run' })
  const first = tabs.contents(a)
  const second = tabs.contents(b)
  assert.equal(first.session, second.session)
  const otherProfile = tabs.contents(tabs.open({ ...owner, profileId: 'two' }))
  const thread = { profileId: 'one', threadId: 'shared', session: { kind: 'thread' } } as const
  const independent = tabs.contents(tabs.open(thread))
  assert.notEqual(first.session, independent.session)
  assert.notEqual(independent.session, tabs.contents(tabs.open({ ...thread, threadId: 'other' })).session)

  const preference = { url: 'https://fixture.invalid/', name: 'theme' }
  if (process.argv.at(-1) === 'restart') {
    const saved = await first.session.cookies.get(preference)
    assert.equal(saved[0]?.value, 'dark')
    assert.deepEqual(await independent.session.cookies.get(preference), [])
    await first.session.clearStorageData({ storages: ['cookies'] })
    assert.deepEqual(await second.session.cookies.get(preference), [])
    assert.equal((await otherProfile.session.cookies.get(preference))[0]?.value, 'light')
    tabs.dispose()
    app.exit(0)
    return
  }
  assert.equal(process.argv.at(-1), 'open')
  for (const [page, value] of [[first, 'dark'], [otherProfile, 'light']] as const) {
    await page.session.cookies.set({ ...preference, value, expirationDate: Date.now() / 1000 + 3600 })
    await page.session.cookies.flushStore()
  }

  const html = 'data:text/html,' + encodeURIComponent('<input id="draft"><div style="height:3000px"></div>')
  // A phone can move its browser hold to a new tab before the first navigation.
  tabs.setPageSize(a, { width: 390, height: 700, scale: 2 })
  tabs.setPageSize(b, { width: 390, height: 700, scale: 2 })
  tabs.setPageSize(b, null)
  await Promise.all([first.loadURL(html), second.loadURL(html)])
  // A page is told of its size a moment after the call.
  const widthIs = async (page: typeof first, width: number) => {
    for (let tries = 0; tries < 50 && await page.executeJavaScript('screen.width') !== width; tries++) await delay(20)
    assert.equal(await page.executeJavaScript('screen.width'), width)
  }
  await widthIs(first, 390)
  const desktop = await second.executeJavaScript('screen.width')
  assert.notEqual(desktop, 390)
  tabs.setPageSize(a, null)
  await widthIs(first, desktop)
  await widthIs(second, desktop)
  const checkColor = async (id: string, channel: number) => {
    // X11 can deliver the previous compositor frame immediately after a DOM edit.
    const deadline = performance.now() + 1500
    do {
      const shot = await tabs.capture(id)
      const pixel = shot.resize({ width: 1, height: 1 }).toBitmap()
      if (pixel[channel] > 210 && pixel[(channel + 1) % 3] < 60) return
      await delay(50)
    } while (performance.now() < deadline)
    assert.fail('The remote viewer never received the changed background')
  }
  const windows = BaseWindow.getAllWindows().length
  const abort = new AbortController()
  const pendingFrame = tabs.capture(a, abort.signal)
  const overlapping = tabs.capture(a)
  abort.abort()
  await Promise.all([
    assert.rejects(overlapping, { code: 'busy' }),
    assert.rejects(pendingFrame)
  ])
  assert.equal(BaseWindow.getAllWindows().length, windows)
  const versionBeforeEdit = tabs.documentVersion(a)
  await first.executeJavaScript("document.body.style.background='red'")
  await second.executeJavaScript("document.body.style.background='lime'")
  assert.equal(tabs.documentVersion(a), versionBeforeEdit)
  await Promise.all([checkColor(a, 2), checkColor(b, 1)])
  // An already-aborted signal rejects without creating a hidden capture surface.
  const cancelledCapture = new AbortController()
  cancelledCapture.abort()
  await assert.rejects(tabs.capture(a, cancelledCapture.signal))
  assert.equal(BaseWindow.getAllWindows().length, windows)
  await first.loadURL(html + '%3Cstyle%3Ebody%7Bbackground:blue%7D%3C/style%3E')
  assert.ok(tabs.documentVersion(a) > versionBeforeEdit)
  await second.executeJavaScript("document.body.style.background='red'")
  await Promise.all([checkColor(a, 0), checkColor(b, 2)])
  assert.equal(BaseWindow.getAllWindows().length, windows)
  assert.ok(BaseWindow.getAllWindows().every(window => !window.isVisible()))
  const panel = new BrowserWindow({ show: false, width: 400, height: 300 })
  const pip = new BrowserWindow({ show: false, width: 320, height: 240 })
  const bounds = { x: 0, y: 0, width: 300, height: 180 }
  await panel.loadURL('about:blank')
  const interrupted = tabs.capture(a)
  tabs.mount(a, { kind: 'panel', window: panel, bounds })
  await assert.rejects(interrupted)
  assert.ok(panel.contentView.children.some(child => 'webContents' in child && child.webContents === first))
  panel.showInactive()
  await first.executeJavaScript("draft.value='local';draft.focus();scrollTo(0,200)")
  await second.executeJavaScript('draft.focus()')
  second.debugger.attach()
  await second.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
  await second.debugger.sendCommand('Input.insertText', { text: 'remote' })
  second.debugger.detach()
  assert.equal(await second.executeJavaScript('draft.value'), 'remote')
  assert.equal(await first.executeJavaScript('document.activeElement === draft'), true)

  const loaded = once(panel.webContents, 'did-finish-load')
  const childCount = panel.contentView.children.length
  panel.reload()
  await loaded
  assert.equal(panel.contentView.children.length, childCount - 1)
  tabs.mount(a, { kind: 'pip', window: pip, bounds })
  pip.showInactive()
  panel.destroy()
  pip.destroy()
  await first.executeJavaScript("document.body.style.background='lime'")
  await checkColor(a, 1)
  assert.equal(tabs.contents(a), first)
  assert.deepEqual(await first.executeJavaScript('[draft.value,scrollY]'), ['local', 200])

  const site = async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html' })
      response.end('<title>Local sign-in</title>')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    return { origin: 'http://127.0.0.1:' + address.port, server }
  }
  const { origin, server } = await site()
  const provider = await site()
  await first.loadURL(origin)
  await first.executeJavaScript(`
    window.reply = new Promise(resolve => window.onmessage = e => {
      if (e.source === window.child && e.origin === '${provider.origin}') resolve(e.data)
    })
    window.child = window.open('${provider.origin}/signin')
    true
  `, true)
  assert.equal(opened.length, 1)
  const popup = tabs.contents(opened[0])
  assert.equal(popup.session, first.session)
  if (popup.isLoadingMainFrame()) await once(popup, 'did-finish-load')
  assert.equal(popup.getURL(), provider.origin + '/signin')
  assert.equal(await popup.executeJavaScript('typeof process'), 'undefined')
  assert.equal(popup.debugger.isAttached(), false)
  assert.equal(await first.executeJavaScript("window.open('file:///') === null", true), true)
  assert.equal(opened.length, 1)
  // A page that a page opened opens pages too, and they stay when it closes.
  await popup.executeJavaScript("window.open('about:blank'); true", true)
  assert.deepEqual(openers, [a, opened[0]])
  const finished = once(popup, 'destroyed')
  await popup.executeJavaScript(`window.opener.postMessage('complete', '${origin}'); setTimeout(() => window.close(), 0); true`)
  assert.equal(await first.executeJavaScript('window.reply'), 'complete')
  assert.equal(BaseWindow.getAllWindows().length, windows)
  await finished
  assert.throws(() => tabs.contents(opened[0]), /closed/)
  assert.equal(tabs.contents(opened[1]).isDestroyed(), false)
  // A window with its own size talks to its page and closes with it; a link's tab stays.
  await first.executeJavaScript("window.open('about:blank', 'signin', 'width=400,height=300'); window.open('about:blank'); true", true)
  assert.equal(opened.length, 4)
  const popupClosed = once(tabs.contents(opened[2]), 'destroyed')
  server.close()
  provider.server.close()
  const destroyed = once(first, 'destroyed')
  tabs.close(a)
  await Promise.all([destroyed, popupClosed])
  assert.throws(() => tabs.contents(opened[2]), /closed/)
  assert.throws(() => tabs.contents(a), /closed/)
  assert.equal(tabs.contents(opened[3]).isDestroyed(), false)
  assert.equal(second.isDestroyed(), false)
  tabs.dispose()
  app.exit(0)
}).catch(error => {
  console.error(error)
  app.exit(1)
})
