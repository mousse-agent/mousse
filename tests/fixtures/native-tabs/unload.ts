import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { app, BrowserWindow, webContents } from 'electron'
import { NativeTabs, UNLOAD_AFTER_MS } from '../../../src/main/browser/NativeTabs'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

// Pages nobody needed for a while are unloaded, and come back as they were; one that could lose something stays loaded.
runWithoutGpu({ app, BrowserWindow })
app.setPath('userData', process.env.TEST_BROWSER_HOME!)

const PAGE = (path: string) => `<!doctype html><title>${path}</title><body style="height:4000px">
<form method="post" action="/answer"><input id="field" value="${path === '/prefilled' ? 'given' : ''}"><textarea id="note"></textarea></form><input id="search" type="search">
<div id="editor" contenteditable></div><div id="mentions" role="combobox" contenteditable></div><iframe sandbox src="/frame"></iframe>
<script>
  if (location.pathname === '/guarded') onbeforeunload = (event) => event.preventDefault()
  // As React does: what is typed becomes the field's own default.
  note.addEventListener('input', () => { note.defaultValue = note.value })
</script>`

const until = async (check: () => unknown, what: string, ms = 5000) => {
  const deadline = Date.now() + ms
  while (!await check()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

app.whenReady().then(async () => {
  const asked: string[] = []
  const server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`)
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(request.url === '/frame' ? 'frame' : PAGE(request.url!))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`

  const window = new BrowserWindow({ show: false, width: 800, height: 600 })
  const held = new Set<string>()
  const closed: string[] = []
  const popups: string[] = []
  const tabs = new NativeTabs({ mayUnload: (id) => !held.has(id), closed: (id) => closed.push(id), popup: (_opener, id) => popups.push(id) })
  const owner = { profileId: 'p1', threadId: 'one', session: { kind: 'thread' as const } }
  const later = () => tabs.unloadIdle(Date.now() + UNLOAD_AFTER_MS)
  const js = (id: string, code: string) => tabs.contents(id).executeJavaScript(code)
  const open = async (path: string) => {
    const id = tabs.open(owner)
    await tabs.navigate(id, origin + path)
    await until(() => tabs.info(id).title === path && !tabs.info(id).loading, `${path} to load`)
    return id
  }
  /** Types as a phone or an agent does, in the hidden page. */
  const type = async (id: string, field: string) => {
    await js(id, `document.getElementById('${field}').focus({ preventScroll: true })`)
    await tabs.input(id, tabs.documentVersion(id), { kind: 'text', text: 'my words' })
    await until(() => js(id, `(document.getElementById('${field}').value ?? ${field}.textContent).includes('my words')`), `words in ${field}`)
  }

  // Unloaded: the page's process ends and the tab stays, by the same name.
  const tab = await open('/first')
  await tabs.navigate(tab, `${origin}/second`)
  await until(() => tabs.info(tab).title === '/second' && !tabs.info(tab).loading, 'the second page')
  const noted = (y: number) => Buffer.from(tabs.contents(tab).navigationHistory.getAllEntries()[1]?.pageState ?? '', 'base64')
    .includes(Buffer.from(Int32Array.of(y).buffer))
  await type(tab, 'search')
  await js(tab, 'scrollTo(0, 1500)')
  // Chromium notes a hidden page's scroll position in its history after 5 s.
  await until(() => noted(1500), 'the scroll position to be noted', 9000)
  const before = { info: tabs.info(tab), version: tabs.documentVersion(tab), pages: tabs.pageCount(tab) }
  const live = webContents.getAllWebContents().length
  await tabs.unloadIdle()
  assert.equal(tabs.unloaded(tab), false, 'a tab used just now stays loaded')
  await later()
  assert.equal(tabs.unloaded(tab), true, 'a tab nobody needed is unloaded, also with words left in its search box')
  await until(() => webContents.getAllWebContents().length === live - 1, 'the page to be gone')
  assert.deepEqual(tabs.info(tab), before.info)
  assert.deepEqual([tabs.list(owner).length, closed], [1, []])
  assert.ok(tabs.documentVersion(tab) > before.version, 'what was seen of the page is out of date')
  await assert.rejects(tabs.input(tab, before.version, { kind: 'click', x: 0, y: 0 }), { code: 'stale_document' })
  assert.equal(tabs.unloaded(tab), true, 'looking at the tab strip or a late click loads nothing')

  // Shown again: the same page, where it was, with its history. It counts as the page the tab had.
  tabs.mount(tab, { kind: 'panel', window, bounds: { x: 0, y: 0, width: 800, height: 600 } })
  assert.deepEqual({ ...tabs.info(tab), loading: false }, before.info)
  await until(() => !tabs.info(tab).loading, 'the page to come back')
  assert.equal(await js(tab, 'location.pathname'), '/second')
  await until(async () => await js(tab, 'scrollY') === 1500, 'the scroll position')
  assert.equal(tabs.pageCount(tab), before.pages)
  await later()
  assert.equal(tabs.unloaded(tab), false, 'a tab on screen stays loaded')
  await tabs.go(tab, 'back')
  await until(() => tabs.info(tab).title === '/first', 'the page before')
  tabs.mount(tab, { kind: 'hidden' })

  // Read or pictured by an agent or a phone, it loads by itself too.
  await until(() => !tabs.info(tab).loading, 'the page before to settle')
  await later()
  assert.equal(tabs.unloaded(tab), true)
  await tabs.waitForContent(tab)
  assert.equal((await tabs.capture(tab)).isEmpty(), false)
  tabs.close(tab)

  // These stay loaded: loading them again could lose something, or bring another page.
  const stay = async (path: string, why: string, prepare: (id: string) => Promise<unknown>) => {
    const id = await open(path)
    await prepare(id)
    await later()
    assert.equal(tabs.unloaded(id), false, why)
    return id
  }
  const words = await stay('/words', 'words typed in a field', (id) => type(id, 'note'))
  await js(words, "note.value = ''")
  await later()
  assert.equal(tabs.unloaded(words), true, 'once the words are gone it may go')
  await stay('/editor', 'words typed in an editor', (id) => type(id, 'editor'))
  await stay('/mentions', 'words typed in an editor that suggests names', (id) => type(id, 'mentions'))
  await stay('/guarded', 'a page that objects to being left', (id) => tabs.input(id, tabs.documentVersion(id), { kind: 'click', x: 0.9, y: 0.9 }))
  for (const enctype of ['application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain'])
    await stay('/form', `the answer to a ${enctype} form`, async (id) => {
      await js(id, `document.forms[0].enctype = '${enctype}'; document.forms[0].submit()`)
      await until(() => tabs.info(id).title === '/answer' && !tabs.info(id).loading, 'the answer')
      await new Promise((resolve) => setTimeout(resolve, 300))
    })
  assert.equal(asked.filter((entry) => entry.endsWith('/answer')).join(), 'POST /answer,POST /answer,POST /answer')

  // A page and the tab it opened stay while they can reach each other, as a sign-in and the page it is for.
  const opens = async (path: string, features: string) => {
    const from = await open(path)
    await tabs.contents(from).executeJavaScript(`window.open('/opened', '_blank'${features}); true`, true)
    const to = popups.at(-1)!
    await until(() => tabs.info(to).title === '/opened' && !tabs.info(to).loading, 'the opened page')
    await later()
    return [from, to]
  }
  const [from, to] = await opens('/signs-in', '')
  assert.deepEqual([tabs.unloaded(from!), tabs.unloaded(to!)], [false, false], 'pages that can reach each other')
  tabs.close(from!)
  await until(async () => (await later(), tabs.unloaded(to!)), 'the opened page to go once the one that opened it is closed')
  const [apart, other] = await opens('/links', ", 'noopener'")
  assert.deepEqual([tabs.unloaded(apart!), tabs.unloaded(other!)], [true, true], 'pages that never could')
  const given = await open('/prefilled')
  await tabs.input(given, tabs.documentVersion(given), { kind: 'click', x: 0.9, y: 0.9 })
  await later()
  assert.equal(tabs.unloaded(given), true, 'words a page came with are not a person\'s')
  const agents = await stay('/held', 'a tab an agent holds', async (id) => held.add(id))
  held.delete(agents)
  await later()
  assert.equal(tabs.unloaded(agents), true)

  // Closing an unloaded tab is a close like any other.
  closed.length = 0
  tabs.close(agents)
  assert.deepEqual(closed, [agents])
  tabs.dispose()
  window.destroy()
  server.close()
  app.exit(0)
}).catch((error) => {
  console.error(error)
  app.exit(1)
})
