import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as wait } from 'node:timers/promises'
import { app, BrowserWindow } from 'electron'
import { NativeTabs } from '../../../src/main/browser/NativeTabs'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

/**
 * A person types in Mousse's window beside a tab an agent browses in: the keyboard stays in the window, whatever loads.
 * The window has to be the active one, which Electron looks at before it moves the keyboard: the test runs this on a
 * private display.
 */
runWithoutGpu({ app, BrowserWindow })
app.setPath('userData', process.env.TEST_BROWSER_HOME!)

const PAGE = `<!doctype html><title>Site</title><a href="/next" style="display:block;font:40px sans-serif">next</a><input id="search" autofocus><input id="other">
<script>search.focus(); window.focus(); addEventListener('load', () => { window.focus(); search.focus() })</script>`

app.whenReady().then(async () => {
  if (!process.env.DISPLAY || !process.env.XAUTHORITY?.includes('xvfb-run.')) throw new Error('Requires a private xvfb-run display')
  const site = createServer((_request, response) => response.setHeader('Content-Type', 'text/html').end(PAGE))
  site.listen(0, '127.0.0.1')
  await once(site, 'listening')
  const { port } = site.address() as { port: number }
  const window = new BrowserWindow({ width: 800, height: 600 })
  await window.loadURL('data:text/html,<textarea id="box" autofocus></textarea>')
  window.show()
  window.focus()
  window.webContents.focus()
  const taken: string[] = []
  let step = ''
  window.webContents.on('blur', () => taken.push(step))
  const during = async (name: string, act: () => unknown) => {
    step = name
    await act()
    await wait(250)
    if (!window.webContents.isFocused()) taken.push(`${name}: still away`)
    window.webContents.focus()
    await wait(50)
  }
  await wait(300)
  assert.ok(window.isFocused() && window.webContents.isFocused(), 'the window is the active one, and someone types in it')

  const tabs = new NativeTabs()
  for (const locked of [true, false]) {
    const who = locked ? 'driven' : 'idle'
    const id = tabs.open({ profileId: 'one', threadId: 'bot-home', session: { kind: 'bot', botId: 'helper' } })
    const page = tabs.contents(id)
    const load = async (host: string) => {
      const loaded = once(page, 'did-finish-load')
      void tabs.navigate(id, `http://${host}:${port}/`)
      await loaded
    }
    await during(`${who}: shown`, () => tabs.mount(id, { kind: 'panel', window, bounds: { x: 400, y: 0, width: 400, height: 600 } }))
    if (locked) await during(`${who}: locked`, () => tabs.setLocked(id, true))
    await during(`${who}: opened a page`, () => load('127.0.0.1'))
    await during(`${who}: went to another site`, () => load('localhost'))
    await during(`${who}: asked for the focus`, () => page.executeJavaScript('window.focus(); search.focus()', true))
    if (locked) {
      // The agent types into the field the page focused by itself, then into one it clicked.
      const typed = async (text: string) => {
        await tabs.input(id, tabs.documentVersion(id), { kind: 'text', text })
        await wait(100)
        return page.executeJavaScript('[search.value, other.value]')
      }
      await during('driven: typed', async () => assert.deepEqual(await typed('hello'), ['hello', '']))
      await during('driven: clicked and typed', async () => {
        const { x, y } = await page.executeJavaScript('(({ x, y, width, height }) => ({ x: (x + width / 2) / innerWidth, y: (y + height / 2) / innerHeight }))(other.getBoundingClientRect())')
        await tabs.input(id, tabs.documentVersion(id), { kind: 'click', x, y })
        await wait(100)
        assert.deepEqual(await typed('there'), ['hello', 'there'])
      })
    } else {
      // A person who reads in the page follows its link: the next page has the keyboard still.
      const before = [...taken]
      page.focus()
      await load('127.0.0.1')
      await wait(250)
      assert.ok(page.isFocused(), 'the page a person reads in keeps the keyboard')
      window.webContents.focus()
      await wait(50)
      taken.splice(0, taken.length, ...before)
    }
    await during(`${who}: hidden`, () => tabs.mount(id, { kind: 'hidden' }))
    await during(`${who}: closed`, () => tabs.close(id))
  }
  assert.deepEqual(taken, [], 'the keyboard never left the message box')
  site.close()
  window.destroy()
  app.exit(0)
}).catch((error) => {
  console.error(error)
  app.exit(1)
})
