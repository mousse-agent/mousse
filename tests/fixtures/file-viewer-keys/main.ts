import { app, BrowserWindow, ipcMain, screen } from 'electron'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachZoomShortcuts, setPageKeyboard } from '../../../src/main/zoomShortcuts'
import { attachFileFullScreen, fileFullScreenFor } from '../../../src/main/fileFullScreen'

/**
 * Real key presses in a real window, through the app's own zoom keys (`attachZoomShortcuts`, which acts before the
 * page sees a key): Control with +, - and 0 zoom the picture while the keyboard is in its place, and the window
 * everywhere else; F and Escape take the place full screen and back.
 */
const directory = process.env.MOUSSE_FILE_VIEWER_KEYS_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 50000).unref()
const delay = (ms: number) => new Promise(done => setTimeout(done, ms))
/**
 * Drawn without any display (Linux, `--ozone-platform=headless`): a real window, smaller than the screen, whose bounds
 * full screen changes, and nothing reaches a desktop. Elsewhere the window is drawn off screen and never changes size.
 */
const DISPLAYLESS = process.platform === 'linux' && process.argv.includes('--ozone-platform=headless')
const SMALL = { x: 100, y: 80, width: 900, height: 640 }

async function main() {
  await app.whenReady()
  app.dock?.hide()
  ipcMain.handle('zoom:pageKeyboard', (event, on: unknown) => { setPageKeyboard(event.sender.id, on === true) })
  ipcMain.handle('window:fileFullScreen', (event, on: unknown) => fileFullScreenFor(event.sender.id)?.set(on === true))
  const server = createServer((request, response) => {
    const assets: Record<string, string> = { '/entry.js': 'entry.js', '/entry.css': 'entry.css' }
    const asset = assets[request.url ?? '']
    response.setHeader('Content-Type', asset?.endsWith('.js') ? 'application/javascript' : asset?.endsWith('.css') ? 'text/css' : 'text/html')
    response.end(asset ? readFileSync(join(directory, asset)) : '<!doctype html><html data-theme="dark"><meta charset="utf-8"><link rel="stylesheet" href="/entry.css"><style>body{margin:0}</style><div id="root"></div><script src="/entry.js"></script></html>')
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const window = new BrowserWindow({
    ...(DISPLAYLESS ? { show: false, frame: false, ...SMALL, fullscreenable: false } : { show: false, width: SMALL.width, height: SMALL.height, useContentSize: true }),
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: false, preload: join(directory, 'preload.cjs') }
  })
  const contents = window.webContents
  attachZoomShortcuts(contents, join(directory, 'window-zoom.json'))
  attachFileFullScreen(window, { displayBounds: (bounds) => screen.getDisplayMatching(bounds).bounds, settleMs: 400 })
  const bounds = () => window.getBounds()
  const execute = <T,>(code: string): Promise<T> => contents.executeJavaScript(code)
  const settle = () => delay(150)
  /** A key as the window gets it from the keyboard, before the page. */
  const press = async (keyCode: string, modifiers: Array<'control' | 'meta'> = []) => {
    contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    if (!modifiers.length && keyCode.length === 1) contents.sendInputEvent({ type: 'char', keyCode })
    contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    await settle()
  }
  const command: Array<'control' | 'meta'> = [process.platform === 'darwin' ? 'meta' : 'control']
  const state = async () => ({ ...(await execute<Record<string, unknown>>('qa.state()')), bounds: bounds() })
  const fullScreenSettle = () => delay(700)
  try {
    await contents.loadURL(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    for (let index = 0; index < 150 && !(await execute<boolean>('Boolean(window.qa) && qa.ready()')); index++) await delay(20)
    // A window drawn off screen never has the system's focus: the page is told it has, so focus moves as it would.
    contents.debugger.attach('1.3')
    await contents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    contents.focus()
    const evidence: Record<string, unknown> = {}

    // The keyboard in the app, outside any viewer: the zoom keys zoom the window.
    await execute('qa.focus("#outside")')
    await settle()
    await press('=', command)
    evidence.outsideIn = { level: contents.getZoomLevel(), zoom: await execute('qa.zoom()') }
    await press('0', command)
    evidence.outsideReset = contents.getZoomLevel()

    // In the place: they zoom the picture, never the window.
    evidence.fitted = await execute('qa.zoom()')
    await execute('qa.focus(".image-viewer")')
    await settle()
    await press('=', command)
    evidence.viewerIn = { level: contents.getZoomLevel(), zoom: await execute('qa.zoom()') }
    await press('-', command)
    await press('-', command)
    evidence.viewerOut = { level: contents.getZoomLevel(), zoom: await execute('qa.zoom()') }
    await press('0', command)
    evidence.viewerReset = { level: contents.getZoomLevel(), zoom: await execute('qa.zoom()') }
    // With the keyboard on the place's bar (its full screen button), still the picture's.
    await execute('qa.focus(".full")')
    await settle()
    await press('-', command)
    evidence.barOut = { level: contents.getZoomLevel(), zoom: await execute('qa.zoom()') }
    // Control and the wheel over the picture zoom it in, not the window.
    const centre = await execute<{ x: number; y: number }>('qa.centre()')
    contents.sendInputEvent({ type: 'mouseWheel', x: centre.x, y: centre.y, deltaX: 0, deltaY: 120, canScroll: true, modifiers: command })
    await settle()
    evidence.wheel = { level: contents.getZoomLevel(), zoom: await execute('qa.zoom()') }

    // Panned toward the picture's corner where it is docked, full screen and back: the same part in the middle.
    await execute('qa.focus(".image-viewer")')
    await settle()
    await execute('qa.pan(1400, 900)')
    await settle()
    evidence.dockedMiddle = await execute('qa.middle()')
    await press('f')
    await fullScreenSettle()
    evidence.dockedFullMiddle = await execute('qa.middle()')
    await press('Escape')
    await fullScreenSettle()
    evidence.dockedBackMiddle = await execute('qa.middle()')

    // F: full screen, the same picture at the same zoom, over the whole display.
    await execute('qa.focus(".image-viewer")')
    await settle()
    evidence.before = await state()
    await press('f')
    await fullScreenSettle()
    evidence.full = await state()
    await press('=', command)
    evidence.fullIn = { level: contents.getZoomLevel(), ...(await state()) }
    // Panned toward the picture's corner, full screen.
    await execute('qa.pan(1400, 900)')
    await settle()
    evidence.pannedFull = await execute('qa.middle()')
    // Typed in a text field of the place, F is a letter.
    await execute('qa.focus("#inside")')
    await settle()
    await press('f')
    evidence.typed = await state()
    // Escape: back where it was, at the zoom it had, the keyboard still in the place.
    await press('Escape')
    await fullScreenSettle()
    evidence.back = await state()
    evidence.pannedBack = await execute('qa.middle()')
    await press('f')
    evidence.typedAgain = await state()

    // Escape in the sandboxed preview, which keeps its keys from the page: full screen still ends, and the window too.
    await execute('qa.focus(".image-viewer")')
    await settle()
    await press('f')
    await fullScreenSettle()
    await execute('qa.focus("#frame")')
    await settle()
    evidence.inFrame = await state()
    await press('Escape')
    await fullScreenSettle()
    evidence.frameEscape = await state()

    // Out of the place again: the window's zoom keys are the window's.
    await execute('qa.focus("#outside")')
    await settle()
    await press('=', command)
    evidence.outsideAgain = contents.getZoomLevel()
    await press('0', command)
    evidence.errors = await execute('qa.errors()')
    evidence.displayless = DISPLAYLESS
    evidence.small = SMALL
    evidence.display = screen.getDisplayMatching(SMALL).bounds
    writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence))
  } finally {
    window.destroy()
    server.close()
  }
}
main().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
