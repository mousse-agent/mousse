import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app, BrowserWindow, session } from 'electron'
import { AGENT_TABS_PER_BOT, AGENT_TABS_PER_THREAD, NativeBrowserHost } from '../../../src/main/browser/NativeBrowserHost'
import { NativeTabs, TABS_PER_PROFILE, browserPartition } from '../../../src/main/browser/NativeTabs'
import { browserPartitionDirectory, drainBrowserPartitionPurges, eraseBrowserPartition } from '../../../src/main/browser/partitionPurge'
import { BROWSER_DOWNLOAD_MAX_BYTES } from '../../../src/shared/browserHostTransport'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

/**
 * What a native tab's session never does and what the host cleans up: no Save dialog (a download is refused and its tab
 * told), no device picker or device permission, no closed tab put back by a capture, agent tabs capped per thread and
 * per bot (the least recently used one not held closes), and a deleted bot's or thread's site data erased.
 */
runWithoutGpu({ app, BrowserWindow })
if (process.platform === 'linux' && process.env.DISPLAY) app.commandLine.appendSwitch('ozone-platform', 'x11')
app.setPath('userData', process.env.TEST_BROWSER_HOME!)

const PROFILE = 'one'
const context = (requestId: string) => ({ profileId: PROFILE, requestId, signal: new AbortController().signal })

app.whenReady().then(async () => {
  const site = createServer((request, response) => {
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
    if (request.url === '/huge.bin') {
      response.setHeader('Content-Type', 'application/octet-stream')
      response.setHeader('Content-Disposition', 'attachment; filename="huge.bin"')
      response.setHeader('Content-Length', String(BROWSER_DOWNLOAD_MAX_BYTES + 1))
      response.flushHeaders()
      const timer = setInterval(() => {
        if (response.destroyed || response.writableEnded) clearInterval(timer)
        else response.write(Buffer.alloc(64 * 1024))
      }, 10)
      request.once('close', () => clearInterval(timer))
      return
    }
    response.setHeader('Content-Type', 'text/html')
    response.end('<title>Page</title><a id="get" href="/report.txt">get</a><a id="trav" href="/traversal.txt">trav</a><a id="huge" href="/huge.bin">huge</a>')
  })
  site.listen(0, '127.0.0.1')
  await once(site, 'listening')
  const address = site.address()
  if (!address || typeof address === 'string') throw new Error('No fixture address')
  const url = `http://127.0.0.1:${address.port}/`

  let tabs!: NativeTabs
  const erased: string[] = []
  const window = new BrowserWindow({ show: false })
  const known = new Set(['kept'])
  const host = new NativeBrowserHost({
    window: () => window,
    profileOf: () => PROFILE,
    thread: async (_sender, threadId) => (known.has(threadId) ? { id: threadId } : null),
    createTabs: (events) => (tabs = new NativeTabs(events)),
    erasePartition: async (partition) => {
      erased.push(partition)
      return eraseBrowserPartition({ userDataPath: app.getPath('userData'), fromPartition: (name) => session.fromPartition(name) }, partition)
    }
  })
  const open = (threadId: string, botId?: string, downloadDir?: string) =>
    host.background.openTab({ threadId, session: botId ? { kind: 'bot', botId } : { kind: 'thread' }, ...(downloadDir ? { downloadDir } : {}) }, context('br_open')) as ReturnType<NativeTabs['info']> & { id: string }

  // Without a download folder, a download is cancelled: no Save dialog, nothing in OS Downloads, tab notified.
  const first = open('thread-a')
  const page = tabs.contents(first.id)
  const guarded = page.session
  for (const event of ['will-download', 'select-hid-device', 'select-serial-port', 'select-usb-device'] as const)
    assert.ok(guarded.listenerCount(event) > 0, `${event} is handled`)
  assert.ok(page.listenerCount('select-bluetooth-device') > 0, 'Web Bluetooth picker is handled')
  const loaded = once(page, 'did-finish-load')
  tabs.navigate(first.id, url)
  await loaded
  const refused = new Promise<void>((resolve) => guarded.once('will-download', () => resolve()))
  await page.executeJavaScript(`document.getElementById('get').click()`)
  await refused
  await delay(100)
  const refusedRecord = tabs.downloads(first.id)
  assert.equal(refusedRecord?.count, 1)
  assert.equal(refusedRecord?.last, 'report.txt')
  assert.equal(refusedRecord?.status, 'cancelled')
  assert.equal(existsSync(join(app.getPath('downloads'), 'report.txt')), false)

  // With a download folder, downloads save automatically with no Save dialog, sanitized names, and size cap.
  const dlDir = join(process.env.TEST_BROWSER_HOME!, 'thread-dl')
  mkdirSync(dlDir, { recursive: true })
  const dlTab = open('thread-dl', undefined, dlDir)
  const dlPage = tabs.contents(dlTab.id)
  const dlLoaded = once(dlPage, 'did-finish-load')
  tabs.navigate(dlTab.id, url)
  await dlLoaded
  const waitCount = async (expected: number): Promise<void> => {
    const deadline = Date.now() + 3000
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
  const capped = tabs.downloads(dlTab.id)
  assert.equal(capped?.count, 3)
  assert.equal(capped?.status, 'cancelled')
  assert.match(capped?.error ?? '', /50 MB/)
  assert.equal(existsSync(join(dlDir, 'huge.bin')), false)
  tabs.close(dlTab.id)
  rmSync(dlDir, { recursive: true, force: true })

  // A tab closed while a hidden capture runs is never put back on the host.
  const racing = open('thread-a')
  const view = (tabs as unknown as { tabs: Map<string, { view: unknown }> }).tabs.get(racing.id)!.view
  // The capture moves the view onto its own surface at once; the close comes while it is there.
  const capture = tabs.capture(racing.id).catch(() => undefined)
  tabs.close(racing.id)
  await capture
  const hostWindow = (tabs as unknown as { host: { contentView: { children: unknown[] } } }).host
  assert.equal(hostWindow.contentView.children.includes(view), false, 'a closed tab stays off the host')

  // Agent tabs are capped per thread: past the cap the least recently used one closes, never one a person holds.
  host.background.control?.(PROFILE, { tabId: first.id, epoch: 1, holder: 'person' })
  const opened = [first.id]
  for (let index = 0; index < AGENT_TABS_PER_THREAD + 2; index++) {
    await delay(2)
    opened.push(open('thread-a').id)
  }
  const live = tabs.list({ profileId: PROFILE, threadId: 'thread-a' }).map((tab) => tab.id)
  assert.equal(live.length, AGENT_TABS_PER_THREAD)
  assert.ok(live.includes(first.id), 'the held tab stays')
  assert.ok(!live.includes(opened[1]!) && !live.includes(opened[2]!), 'the oldest free tabs closed')
  assert.ok(live.includes(opened.at(-1)!), 'the newest is open')

  // And per bot, across its threads.
  for (let index = 0; index < AGENT_TABS_PER_BOT + 3; index++) open(index % 2 ? 'bot-run' : 'bot-home', 'helper')
  const botTabs = tabs.owners().filter(({ owner }) => owner.session.kind === 'bot' && owner.session.botId === 'helper')
  assert.equal(botTabs.length, AGENT_TABS_PER_BOT)

  // Tabs a page opens have the same cap: past it, the page's new tab is refused.
  const opener = open('thread-p')
  const openerLoaded = once(tabs.contents(opener.id), 'did-finish-load')
  tabs.navigate(opener.id, url)
  await openerLoaded
  for (let index = 0; index < AGENT_TABS_PER_THREAD + 3; index++)
    await tabs.contents(opener.id).executeJavaScript(`window.open(${JSON.stringify(url)}, '_blank'); true`, true)
  await delay(100)
  assert.equal(tabs.list({ profileId: PROFILE, threadId: 'thread-p' }).length, 1 + AGENT_TABS_PER_THREAD)

  // However many threads: one profile never holds more tabs than the service can list in one answer.
  const many = { profileId: 'many', session: { kind: 'thread' } as const }
  for (let index = 0; index < TABS_PER_PROFILE; index++) tabs.open({ ...many, threadId: `t-${index % 40}` })
  assert.throws(() => tabs.open({ ...many, threadId: 't-new' }), (error: { code?: string }) => error.code === 'busy')
  tabs.closeWhere((owner) => owner.profileId === 'many')

  // A deleted bot's tabs close and its site data is erased; nothing of another bot or thread.
  const other = open('other-home', 'other')
  const helperTab = botTabs[0]!.id
  const helperLoaded = once(tabs.contents(helperTab), 'did-finish-load')
  tabs.navigate(helperTab, url)
  await helperLoaded
  await tabs.contents(helperTab).executeJavaScript(`localStorage.setItem('signedIn', 'yes')`)
  const helperPartition = browserPartition(PROFILE, { kind: 'bot', botId: 'helper' }, '')
  const helperSession = session.fromPartition(helperPartition)
  await helperSession.cookies.set({ url, name: 'sid', value: 'abc' })
  await helperSession.flushStorageData()
  const closed = await host.background.forgetSession({ session: { kind: 'bot', botId: 'helper' }, erase: true }, context('br_forget'))
  assert.equal(closed, AGENT_TABS_PER_BOT)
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
  tabs.navigate(gone.id, url)
  await goneLoaded
  host.threadRemoved(PROFILE, 'gone-thread')
  for (let tries = 0; tries < 100 && tabs.ownerOf(gone.id); tries++) await delay(10)
  assert.equal(tabs.ownerOf(gone.id), undefined)
  for (let tries = 0; tries < 100 && erased.length < 2; tries++) await delay(10)
  assert.deepEqual(erased.slice(1), [browserPartition(PROFILE, { kind: 'thread' }, 'gone-thread')])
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
