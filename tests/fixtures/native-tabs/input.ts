import assert from 'node:assert/strict'
import { once } from 'node:events'
import { app, BrowserWindow } from 'electron'
import { NativeBrowserHost } from '../../../src/main/browser/NativeBrowserHost'
import { NativeTabs, UNLOAD_AFTER_MS } from '../../../src/main/browser/NativeTabs'
import { BrowserHostClient } from '../../../src/main/browser/BrowserHostClient'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

runWithoutGpu({ app, BrowserWindow })
app.setPath('userData', process.env.TEST_BROWSER_HOME!)

app.whenReady().then(async () => {
  let tabs!: NativeTabs
  const panel = new BrowserWindow({ show: false, width: 640, height: 480 })
  const host = new NativeBrowserHost({
    window: () => panel,
    profileOf: () => process.env.TEST_PROFILE!,
    thread: async () => { throw new Error('No renderer connection exists') },
    createTabs: events => {
      tabs = new NativeTabs(events)
      return tabs
    }
  })

  // Mount desktop Tab A in `panel` and focus its input before MMS drives hidden Tab B.
  const desktopTab = host.background.openTab(
    { threadId: process.env.TEST_DESKTOP_THREAD!, session: { kind: 'thread' }, openedBy: 'person', url: process.env.TEST_URL! },
    { profileId: process.env.TEST_PROFILE!, requestId: 'br_desktop_open', signal: new AbortController().signal }
  )
  const desktopPage = tabs.contents(desktopTab.id)
  if (desktopPage.isLoading()) await once(desktopPage, 'did-finish-load')
  tabs.mount(desktopTab.id, { kind: 'panel', window: panel, bounds: { x: 0, y: 0, width: 640, height: 480 } })
  desktopPage.focus()
  await desktopPage.executeJavaScript("box.value='desktop-focus';box.focus()")

  const readDesktop = () => desktopPage.executeJavaScript(
    '({ active: document.activeElement?.id, value: box.value, hasFocus: document.hasFocus() })'
  )
  const before = await readDesktop()
  assert.equal(before.active, 'box')
  assert.equal(before.value, 'desktop-focus')
  assert.equal(panel.isVisible(), false)

  const client = new BrowserHostClient({
    homeDir: process.env.TEST_BROWSER_HOME!,
    profileId: process.env.TEST_PROFILE!,
    endpoint: process.env.TEST_ENDPOINT!,
    ownerToken: process.env.TEST_OWNER!,
    handler: host.background
  })
  // `unload`: ten minutes in which nobody needed a tab went by.
  const done = new Promise<void>((resolve) => process.stdin.on('data', (said) => {
    if (String(said) === 'unload') void tabs.unloadIdle(Date.now() + UNLOAD_AFTER_MS)
    else resolve()
  }))
  await client.connect()
  await done

  // The OS may leave a hidden window unfocused. Its active field and focus must stay unchanged.
  assert.deepEqual(await readDesktop(), before)
  assert.equal(panel.isVisible(), false)

  await client.disconnect()
  host.dispose()
  if (!panel.isDestroyed()) panel.destroy()
  app.exit(0)
}).catch(error => {
  console.error(error)
  app.exit(1)
})
