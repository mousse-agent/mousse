import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app, BrowserWindow, session } from 'electron'
import { NativeBrowserHost } from '../../../src/main/browser/NativeBrowserHost'
import { NativeTabs, browserPartition } from '../../../src/main/browser/NativeTabs'
import { reducedChromeUserAgent } from '../../../src/main/browser/browserIdentity'
import { browserPartitionDirectory, drainBrowserPartitionPurges, eraseBrowserPartition } from '../../../src/main/browser/partitionPurge'
import { AGENT_TABS_MAX } from '../../../src/shared/browserHostTransport'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

/**
 * What a native tab's session never does and what the host cleans up: no Save dialog (a download is refused and its tab
 * told), no device picker or device permission, no page that asks to stay left behind, no closed tab put back by a
 * capture, no page of an agent opening tabs without end, and a deleted bot's or thread's site data erased.
 */
runWithoutGpu({ app, BrowserWindow })
app.setPath('userData', process.env.TEST_BROWSER_HOME!)

const PROFILE = 'one'
/** More than the 50 MB a download was once held to. */
const HUGE = 60 * 1024 * 1024
const context = (requestId: string) => ({ profileId: PROFILE, requestId, signal: new AbortController().signal })

app.whenReady().then(async () => {
  const seenHeaders: Array<{ url: string; userAgent?: string; secChUa?: string }> = []
  const site = createServer((request, response) => {
    seenHeaders.push({
      url: request.url ?? '',
      userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : undefined,
      secChUa: typeof request.headers['sec-ch-ua'] === 'string' ? request.headers['sec-ch-ua'] : undefined
    })
    if (request.url === '/report.txt') {
      response.setHeader('Content-Type', 'application/octet-stream')
      response.setHeader('Content-Disposition', 'attachment; filename="report.txt"')
      response.end('secret report')
      return
    }
    if (request.url === '/traversal.txt') {
      response.setHeader('Content-Type', 'application/octet-stream')
      response.setHeader('Content-Disposition', 'attachment; filename="../../statement.pdf"')
      response.end('statement bytes')
      return
    }
    const cut = request.url?.startsWith('/cut')
    if (cut || request.url === '/huge.bin') {
      response.setHeader('Content-Type', 'application/octet-stream')
      response.setHeader('Content-Disposition', 'attachment; filename="huge.bin"')
      if (request.url !== '/cut-chunked') response.setHeader('Content-Length', String(HUGE))
      // With one of these Chromium could go on later, so it reports the drop another way.
      if (request.url === '/cut-tagged') { response.setHeader('ETag', '"one"'); response.setHeader('Accept-Ranges', 'bytes') }
      if (cut) response.write(Buffer.alloc(1024 * 1024), () => setTimeout(() => response.destroy(), 50))
      else response.end(Buffer.alloc(HUGE))
      return
    }
    response.setHeader('Content-Type', 'text/html')
    response.end('<title>Page</title><a id="get" href="/report.txt">get</a><a id="trav" href="/traversal.txt">trav</a><a id="huge" href="/huge.bin">huge</a>'
      + ['cut', 'cut-tagged', 'cut-chunked'].map((name) => `<a id="${name}" href="/${name}">${name}</a>`).join(''))
  })
  site.listen(0, '127.0.0.1')
  await once(site, 'listening')
  const address = site.address()
  if (!address || typeof address === 'string') throw new Error('No fixture address')
  const url = `http://127.0.0.1:${address.port}/`

  let tabs!: NativeTabs
  const erased: string[] = []
  const told: unknown[] = []
  const window = new BrowserWindow({ show: false })
  const known = new Set(['kept'])
  const host = new NativeBrowserHost({
    window: () => window,
    profileOf: () => PROFILE,
    thread: async (_sender, threadId) => (known.has(threadId) ? { id: threadId } : null),
    createTabs: (events) => (tabs = new NativeTabs(events)),
    control: async (_profileId, request) => (told.push(request), {}),
    erasePartition: async (partition) => {
      erased.push(partition)
      return eraseBrowserPartition({ userDataPath: app.getPath('userData'), fromPartition: (name) => session.fromPartition(name) }, partition)
    }
  })
  const open = (threadId: string, botId?: string, downloadDir?: string) =>
    host.background.openTab({ threadId, session: botId ? { kind: 'bot', botId } : { kind: 'thread' }, openedBy: 'agent', ...(downloadDir ? { downloadDir } : {}) }, context('br_open')) as ReturnType<NativeTabs['info']> & { id: string }

  // Without a download folder, a download is cancelled: no Save dialog, nothing in OS Downloads, tab notified.
  const first = open('thread-a')
  const page = tabs.contents(first.id)
  const guarded = page.session
  for (const event of ['will-download', 'select-hid-device', 'select-serial-port', 'select-usb-device'] as const)
    assert.ok(guarded.listenerCount(event) > 0, `${event} is handled`)
  assert.ok(page.listenerCount('select-bluetooth-device') > 0, 'Web Bluetooth picker is handled')
  const loaded = once(page, 'did-finish-load')
  void tabs.navigate(first.id, url)
  await loaded
  // Native tab sessions send plain Chrome UA + Chromium client hints matching navigator.userAgentData,
  // while leaving app.userAgentFallback with Electron's own identity.
  const expectedChromeUa = reducedChromeUserAgent(process.versions.chrome, process.platform)
  assert.ok(app.userAgentFallback.includes('Electron/'), 'app.userAgentFallback keeps Electron identity')
  const firstRequest = seenHeaders.find((entry) => entry.url === '/')
  assert.equal(firstRequest?.userAgent, expectedChromeUa)
  assert.equal(await page.executeJavaScript('navigator.userAgent'), expectedChromeUa)
  const expectedSecChUa = await page.executeJavaScript(
    `navigator.userAgentData.brands.map((entry) => '"' + entry.brand + '";v="' + entry.version + '"').join(', ')`
  )
  assert.equal(firstRequest?.secChUa, expectedSecChUa)
  const refused = new Promise<void>((resolve) => guarded.once('will-download', () => resolve()))
  await page.executeJavaScript(`document.getElementById('get').click()`)
  await refused
  await delay(100)
  const refusedRecord = tabs.downloads(first.id)
  assert.equal(refusedRecord?.count, 1)
  assert.equal(refusedRecord?.last, 'report.txt')
  assert.equal(refusedRecord?.status, 'cancelled')
  assert.equal(existsSync(join(app.getPath('downloads'), 'report.txt')), false)

  // With a download folder, downloads save automatically with no Save dialog and sanitized names, whatever their size.
  const dlDir = join(process.env.TEST_BROWSER_HOME!, 'thread-dl')
  mkdirSync(dlDir, { recursive: true })
  const dlTab = open('thread-dl', undefined, dlDir)
  const dlPage = tabs.contents(dlTab.id)
  const dlLoaded = once(dlPage, 'did-finish-load')
  void tabs.navigate(dlTab.id, url)
  await dlLoaded
  const waitCount = async (expected: number): Promise<void> => {
    const deadline = Date.now() + 10_000
    while ((tabs.downloads(dlTab.id)?.count ?? 0) < expected) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for download #${expected}, got ${JSON.stringify(tabs.downloads(dlTab.id))}`)
      await delay(20)
    }
  }
  await dlPage.executeJavaScript(`document.getElementById('get').click()`)
  await waitCount(1)
  const saved1 = tabs.downloads(dlTab.id)
  assert.equal(saved1?.count, 1)
  assert.equal(saved1?.status, 'saved')
  assert.equal(saved1?.path, join(dlDir, 'report.txt'))
  assert.equal(readFileSync(saved1!.path!, 'utf8'), 'secret report')
  assert.equal(existsSync(join(app.getPath('downloads'), 'report.txt')), false)

  await dlPage.executeJavaScript(`document.getElementById('trav').click()`)
  await waitCount(2)
  const saved2 = tabs.downloads(dlTab.id)
  assert.equal(saved2?.count, 2)
  assert.equal(saved2?.status, 'saved')
  assert.ok(saved2?.path?.startsWith(dlDir + '/'), `saved inside thread folder: ${saved2?.path}`)
  assert.ok(saved2?.path?.endsWith('statement.pdf'), `keeps file extension/name: ${saved2?.path}`)
  assert.ok(!saved2!.path!.slice(dlDir.length + 1).includes('/'), 'no path traversal')
  assert.equal(readFileSync(saved2!.path!, 'utf8'), 'statement bytes')

  await dlPage.executeJavaScript(`document.getElementById('huge').click()`)
  await waitCount(3)
  const huge = tabs.downloads(dlTab.id)
  assert.deepEqual([huge?.count, huge?.status, huge?.size], [3, 'saved', HUGE])
  assert.equal(statSync(huge!.path!).size, HUGE)
  rmSync(huge!.path!)

  // One whose connection drops failed, however Chromium reports it, and nothing of it stays in the folder.
  const finished = readdirSync(dlDir).sort()
  for (const [index, name] of ['cut', 'cut-tagged', 'cut-chunked'].entries()) {
    await dlPage.executeJavaScript(`document.getElementById('${name}').click()`)
    await waitCount(4 + index)
    assert.deepEqual([tabs.downloads(dlTab.id)?.count, tabs.downloads(dlTab.id)?.status], [4 + index, 'failed'], name)
    assert.deepEqual(readdirSync(dlDir).sort(), finished, `${name} leaves nothing`)
  }
  tabs.close(dlTab.id)
  rmSync(dlDir, { recursive: true, force: true })

  // A page that asks to stay (`beforeunload`: unsaved input) is not left, and the caller is told; any other is.
  const form = open('thread-form')
  const formPage = tabs.contents(form.id)
  const move = (to: { url: string } | { history: 'reload' }) => host.background.navigate({ threadId: 'thread-form', tabId: form.id, documentVersion: tabs.documentVersion(form.id), to }, context('br_move'))
  const formLoaded = once(formPage, 'did-finish-load')
  assert.equal(await move({ url: `${url}form` }), true)
  await formLoaded
  await formPage.executeJavaScript(`document.title = 'typed'; onbeforeunload = (event) => event.preventDefault(); true`, true)
  const shown = tabs.pageCount(form.id)
  for (const to of [{ url: `${url}next` }, { history: 'reload' }] as const) {
    assert.equal(await move(to), false)
    assert.deepEqual([formPage.getURL(), formPage.getTitle(), tabs.pendingUrl(form.id), tabs.pageCount(form.id)], [`${url}form`, 'typed', undefined, shown], 'the page stays as it was')
    // Chromium drops a navigation asked for in the same moment it kept the page; the service's next one is never that near.
    await delay(20)
  }
  await formPage.executeJavaScript('onbeforeunload = null')
  const left = once(formPage, 'did-finish-load')
  assert.equal(await move({ url: `${url}next` }), true)
  await left
  assert.equal(tabs.pageCount(form.id), shown + 1)
  tabs.close(form.id)

  // Nothing here closes a tab to make room: the service decides which close. But a page of an agent opens tabs only up to
  // the agents' limit for their browser, a thread's or a bot's across its threads.
  const crowd = async (openerId: string) => {
    const openerLoaded = once(tabs.contents(openerId), 'did-finish-load')
    void tabs.navigate(openerId, url)
    await openerLoaded
    for (let index = 0; index < AGENT_TABS_MAX + 3; index++)
      await tabs.contents(openerId).executeJavaScript(`window.open(${JSON.stringify(url)}, '_blank'); true`, true)
    await delay(100)
  }
  await crowd(open('thread-p').id)
  assert.equal(tabs.list({ profileId: PROFILE, threadId: 'thread-p' }).length, AGENT_TABS_MAX)
  const helperTab = open('bot-home', 'helper').id
  const ran = open('bot-run', 'helper').id
  await crowd(ran)
  const botTabs = tabs.owners().filter(({ owner }) => owner.session.kind === 'bot' && owner.session.botId === 'helper')
  assert.equal(botTabs.length, AGENT_TABS_MAX)

  // A deleted bot's tabs close and its site data is erased; nothing of another bot or thread.
  const other = open('other-home', 'other')
  const helperLoaded = once(tabs.contents(helperTab), 'did-finish-load')
  void tabs.navigate(helperTab, url)
  await helperLoaded
  await tabs.contents(helperTab).executeJavaScript(`localStorage.setItem('signedIn', 'yes')`)
  const helperPartition = browserPartition(PROFILE, { kind: 'bot', botId: 'helper' }, '')
  const helperSession = session.fromPartition(helperPartition)
  await helperSession.cookies.set({ url, name: 'sid', value: 'abc' })
  await helperSession.flushStorageData()
  const closed = await host.background.forgetSession({ session: { kind: 'bot', botId: 'helper' }, erase: true }, context('br_forget'))
  assert.equal(closed, AGENT_TABS_MAX)
  assert.deepEqual(erased, [helperPartition])
  assert.deepEqual(await helperSession.cookies.get({ name: 'sid' }), [])
  assert.ok(tabs.ownerOf(other.id), "another bot's tab stays")
  assert.ok(tabs.list({ profileId: PROFILE, threadId: 'thread-a' }).length > 0, "a thread's tabs stay")
  // Its folder goes at the next start, before any page can open in it.
  assert.deepEqual(await drainBrowserPartitionPurges(app.getPath('userData')), [helperPartition])
  assert.equal(existsSync(browserPartitionDirectory(app.getPath('userData'), helperPartition)!), false)

  // A thread the service confirms gone: its tabs close and its own site data is erased. An archived one is only closed.
  const gone = open('gone-thread')
  const goneLoaded = once(tabs.contents(gone.id), 'did-finish-load')
  void tabs.navigate(gone.id, url)
  await goneLoaded
  host.threadRemoved(PROFILE, 'gone-thread')
  for (let tries = 0; tries < 100 && tabs.ownerOf(gone.id); tries++) await delay(10)
  assert.equal(tabs.ownerOf(gone.id), undefined)
  for (let tries = 0; tries < 100 && erased.length < 2; tries++) await delay(10)
  assert.deepEqual(erased.slice(1), [browserPartition(PROFILE, { kind: 'thread' }, 'gone-thread')])

  // MMS hears of a tab whose own page closed it, once, and of none closed here.
  assert.deepEqual(told, [])
  const portal = open('sign-in')
  const portalLoaded = once(tabs.contents(portal.id), 'did-finish-load')
  void tabs.navigate(portal.id, url)
  await portalLoaded
  await tabs.contents(portal.id).executeJavaScript(`window.signIn = open('/'); setTimeout(() => signIn.close(), 300); undefined`, true)
  assert.equal(tabs.list({ profileId: PROFILE, threadId: 'sign-in' }).length, 2)
  for (let tries = 0; tries < 300 && told.length === 0; tries++) await delay(10)
  assert.equal(tabs.list({ profileId: PROFILE, threadId: 'sign-in' }).length, 1)
  assert.deepEqual(told, [{ op: 'gone' }])

  const kept = open('kept')
  host.threadArchived(PROFILE, 'kept')
  assert.equal(tabs.ownerOf(kept.id), undefined)
  assert.equal(erased.length, 2, 'an archived thread keeps its site data')

  host.dispose()
  window.destroy()
  site.close()
  app.exit(0)
}).catch((error) => {
  console.error(error)
  app.exit(1)
})
