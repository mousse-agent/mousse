import { app, BrowserWindow, netLog, session } from 'electron'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { HOSTILE } from './source'

/**
 * An HTML card drawn by the real component in a real window: an ordinary one, one too wide for its chat, and one that
 * tries to run, to be used and to ask for things. Chromium's own network log is the witness of what was asked for: all
 * names end in `.invalid`, so nothing is ever really reached. A page nothing guards gets the same source, so the log is
 * known to show it.
 */
const directory = process.env.MOUSSE_BOT_HTML_CARD_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 40_000).unref()
const delay = (ms: number) => new Promise((done) => setTimeout(done, ms))

async function main() {
  await app.whenReady()
  app.dock?.hide()
  /** What was asked of the window's own address, beside the page. */
  const asked: string[] = []
  const server = createServer((request, response) => {
    const asset = { '/entry.js': 'application/javascript', '/entry.css': 'text/css' }[request.url ?? '']
    response.setHeader('Content-Type', asset ?? 'text/html')
    if (!asset && request.url !== '/' && request.url !== '/control') asked.push(request.url!)
    response.end(asset ? readFileSync(join(directory, request.url!.slice(1))) : request.url === '/control' ? '<!doctype html>' : '<!doctype html><html data-theme="dark"><meta charset="utf-8"><link rel="stylesheet" href="/entry.css"><style>*{box-sizing:border-box}:root{--text-primary:rgb(1, 2, 3)}body{margin:0;font-family:Geist,monospace}</style><div id="root"></div><script src="/entry.js"></script></html>')
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const home = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const log = join(directory, 'net.json')
  const evidence: Record<string, unknown> = {}
  const window = new BrowserWindow({ show: false, width: 900, height: 700, useContentSize: true, webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true } })
  const control = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition('control'), contextIsolation: true, nodeIntegration: false, sandbox: true } })
  const execute = <T,>(code: string) => window.webContents.executeJavaScript(code) as Promise<T>
  const settle = () => delay(200)
  try {
    await window.loadURL(home)
    window.webContents.debugger.attach('1.3')
    await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    // Motion on, so a card's own animations would run if they could.
    await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })

    await execute("qa.render('layout', 600)")
    await settle()
    evidence.layout = await execute('qa.drawn()')
    evidence.letters = await execute('qa.letters()')
    evidence.shown = await execute('qa.asked()')
    await execute('qa.recolour()')
    await settle()
    evidence.recoloured = await execute('qa.drawn()')
    await execute('qa.move()')
    await settle()
    evidence.moved = await execute('qa.drawn()')

    await execute("qa.render('wide', 600)")
    await settle()
    evidence.wide = await execute('qa.drawn()')
    await execute('qa.resize(300)')
    await settle()
    evidence.narrowed = await execute('qa.drawn()')

    await execute("qa.render('follows', 600)")
    await delay(1_500)
    evidence.follows = await execute('qa.heights(20)')

    await netLog.startLogging(log, { captureMode: 'everything' })
    await execute("qa.render('hostile', 600)")
    await settle()
    evidence.hostile = await execute('qa.drawn()')
    // A press on what was a link and a button, a key and Tab, and the wheel: all the chat's.
    for (const words of ['Open the shop', 'Buy now']) {
      const { x, y } = await execute<{ x: number; y: number }>(`qa.point(${JSON.stringify(words)})`)
      for (const type of ['mouseDown', 'mouseUp'] as const) window.webContents.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 })
      await settle()
    }
    await execute("qa.focus('before')")
    const reached: unknown[] = []
    for (let index = 0; index < 2; index++) {
      for (const type of ['keyDown', 'keyUp'] as const) window.webContents.sendInputEvent({ type, keyCode: 'Tab' })
      await settle()
      reached.push(await execute('qa.focused()'))
    }
    evidence.reached = reached
    await execute('qa.scroll(0)')
    const { x, y } = await execute<{ x: number; y: number }>("qa.point('words')")
    window.webContents.sendInputEvent({ type: 'mouseWheel', x, y, deltaX: 0, deltaY: -120, canScroll: true })
    await settle()
    evidence.scrolled = await execute('qa.scrolled()')
    evidence.heard = await execute('qa.heard()')
    // The control is given longer than a refresh waits, and the card all that time too.
    await control.loadURL(`${home}/control`)
    await control.webContents.executeJavaScript(`document.open();document.write(${JSON.stringify(HOSTILE.replaceAll('.invalid', '-control.invalid').replaceAll('here.png', 'control.png'))});document.close()`)
    await delay(2_000)
    evidence.askedFor = await execute('qa.asked()')
    evidence.ran = await execute('qa.ran()')
    evidence.errors = await execute('qa.errors()')
    evidence.at = window.webContents.getURL() === `${home}/`
    evidence.askedHere = asked
    await execute('qa.unmount()')
  } finally {
    window.destroy()
    control.destroy()
    server.close()
    if (netLog.currentlyLogging) await netLog.stopLogging()
  }
  evidence.names = [...new Set(readFileSync(log, 'utf8').match(/[a-z-]+\.invalid/g) ?? [])].sort()
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence))
  app.exit(0)
}
main().catch((error) => { console.error(error); app.exit(1) })
