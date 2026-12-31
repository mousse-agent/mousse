import { app, BrowserWindow, Menu, WebContentsView } from 'electron'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { setupApplicationMenu } from '../../../src/main/applicationMenu'
import { attachZoomShortcuts, keptZoomPreferences } from '../../../src/main/zoomShortcuts'
import { KEPT_ZOOM_ARGUMENT } from '../../../src/shared/keptZoom'

/**
 * The main window opened from a new folder each time, as at every start of an AppImage, with the app's own zoom keys
 * preload, zoom keys and menu. Each zoom in the evidence is the pixel ratio the page's first script saw, then the one the
 * loaded page has. The main process is busy as each page arrives, so Chromium's own correction comes too late.
 */
const directory = process.env.MOUSSE_WINDOW_ZOOM_DIRECTORY!
app.setPath('userData', join(directory, 'user-data'))
runWithoutGpu({ app, BrowserWindow })
setTimeout(() => app.exit(1), 25000).unref()

const page = (folder: string): string => {
  mkdirSync(join(directory, folder), { recursive: true })
  const file = join(directory, folder, 'index.html')
  writeFileSync(file, '<!doctype html><meta charset="utf-8"><script>window.first = devicePixelRatio</script><p>Mousse</p>')
  return file
}

const zooms = (window: BrowserWindow): Promise<number[]> => window.webContents.executeJavaScript('[first, devicePixelRatio]')

/** Main hears of a page only some time after it has run its first script, as on a busy computer. */
let busy = 0
const beBusyAsPagesArrive = (window: BrowserWindow): void => {
  // Electron's own event for it, which its types leave out: Chromium sends the page to the window right after.
  window.webContents.on('-ready-to-commit-navigation' as 'did-navigate', () => setImmediate(() => {
    busy += 1
    for (const until = Date.now() + 250; Date.now() < until;);
  }))
}

async function open(folder: string): Promise<{ window: BrowserWindow; zooms: number[] }> {
  const file = join(directory, 'user-data', 'window-zoom.json')
  const window = new BrowserWindow({
    width: 800,
    height: 600,
    show: false,
    webPreferences: { preload: join(directory, 'preload.cjs'), sandbox: false, ...keptZoomPreferences(file), additionalArguments: [KEPT_ZOOM_ARGUMENT] }
  })
  attachZoomShortcuts(window.webContents, file)
  beBusyAsPagesArrive(window)
  await window.loadFile(page(folder))
  window.show()
  window.webContents.focus()
  return { window, zooms: await zooms(window) }
}

async function loadAgain(window: BrowserWindow): Promise<number[]> {
  const loaded = once(window.webContents, 'did-finish-load')
  window.webContents.reload()
  await loaded
  return zooms(window)
}

const choose = (label: string): void => {
  const view = Menu.getApplicationMenu()!.items.find((item) => item.label === 'View')!
  view.submenu!.items.find((item) => item.label === label)!.click()
}

const press = async (window: BrowserWindow, keyCode: string): Promise<void> => {
  const pressed = once(window.webContents, 'before-input-event')
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] })
  await pressed
}

void (async () => {
  await app.whenReady()
  setupApplicationMenu()
  const evidence: Record<string, unknown> = {}

  const start = await open('one')
  evidence.start = start.zooms
  await press(start.window, '=')
  choose('Zoom In')
  start.window.destroy()

  // Chromium's own memory has another zoom for the next folder.
  const other = new BrowserWindow({ show: false })
  await other.loadFile(page('two'))
  other.webContents.setZoomLevel(3)
  other.destroy()

  const kept = await open('two')
  evidence.afterKeyAndMenu = kept.zooms
  evidence.afterReload = await loadAgain(kept.window)
  // A page that crashed gets a new process, which knows nothing of the zoom.
  const gone = once(kept.window.webContents, 'render-process-gone')
  kept.window.webContents.forcefullyCrashRenderer()
  await gone
  evidence.afterCrash = await loadAgain(kept.window)
  kept.window.webContents.focus()
  // A browser page in the window has the keyboard: the menu zooms that page only.
  const browser = new WebContentsView()
  kept.window.contentView.addChildView(browser)
  browser.setBounds({ x: 0, y: 0, width: 400, height: 300 })
  await browser.webContents.loadURL('data:text/html,<p>A page</p>')
  browser.webContents.focus()
  choose('Zoom Out')
  evidence.browserLevel = browser.webContents.getZoomLevel()
  browser.webContents.close()
  kept.window.destroy()

  const afterBrowser = await open('three')
  evidence.afterBrowserPage = afterBrowser.zooms
  await press(afterBrowser.window, '0')
  afterBrowser.window.destroy()

  const afterReset = await open('four')
  evidence.afterReset = afterReset.zooms
  afterReset.window.destroy()

  evidence.busy = busy
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence))
  app.exit(0)
})().catch((error) => {
  console.error(error)
  app.exit(1)
})
app.on('window-all-closed', () => {})
