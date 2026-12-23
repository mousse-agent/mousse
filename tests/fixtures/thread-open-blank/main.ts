import { app, BrowserWindow } from 'electron'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const directory = process.env.MOUSSE_THREAD_OPEN_BLANK_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 60000).unref()
const delay = (ms: number) => new Promise(done => setTimeout(done, ms))

async function main() {
  await app.whenReady()
  app.dock?.hide()
  const server = createServer((request, response) => {
    const assets: Record<string, string> = { '/entry.js': 'entry.js', '/entry.css': 'entry.css', '/styles.css': 'css/styles.css' }
    const asset = assets[request.url ?? '']
    response.setHeader('Content-Type', asset?.endsWith('.js') ? 'application/javascript' : asset?.endsWith('.css') ? 'text/css' : 'text/html')
    response.end(asset ? readFileSync(join(directory, asset)) : '<!doctype html><html data-theme="dark"><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/entry.css"><style>body{margin:0}</style><div id="root"></div><script src="/entry.js"></script></html>')
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const window = new BrowserWindow({ show: false, width: 900, height: 760, useContentSize: true, webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true } })
  const rendererErrors: string[] = []
  window.webContents.on('console-message', event => { if (event.level === 'error') rendererErrors.push(event.message) })
  const execute = async <T,>(code: string): Promise<T> => {
    try { return await window.webContents.executeJavaScript(code) }
    catch (error) { throw new Error(`Renderer script failed: ${code}; ${String(error)}; ${rendererErrors.join(';')}`, { cause: error }) }
  }
  try {
    await window.loadURL(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    for (let index = 0; index < 150 && !(await execute<boolean>('Boolean(window.qa)')); index++) await delay(20)
    // Switching between running threads, each a new transcript, as the app mounts one per thread.
    const opens: Record<string, unknown> = {}
    for (const name of ['first', 'second', 'third']) opens[name] = await execute(`qa.open(${JSON.stringify(name)}, 120, 40)`)
    // Left at its end, a thread opens at its end again.
    opens.firstAgain = await execute('qa.open("first", 120, 40)')
    // Read up in its history, a thread reopens with the same turn at the same place: long (windowed) or short, when
    // its transcript is still loading as it opens, and under Strict Mode's second run of each effect.
    const reopened = {
      windowed: await execute('qa.reopenReading("reader", 120)'),
      short: await execute('qa.reopenReading("short-reader", 24)'),
      loading: await execute('qa.reopenReading("loading-reader", 120, true)'),
      strict: await execute('qa.reopenReading("strict-reader", 120, false, true)'),
      strictShort: await execute('qa.reopenReading("strict-short-reader", 24, false, true)'),
    }
    const newestPart = await execute('qa.openNewestPart("newest", 120, 40)')
    const newestPartOpening = await execute('qa.openNewestPart("newest-opening", 120, 40, true)')
    const longPrompt = await execute('qa.openLongPrompt("long-prompt", false)')
    const subagent = await execute('qa.openLongPrompt("subagent", true)')
    const panelOpenClose = await execute('qa.resizeDuringReply("panel", [900, 440], 900)')
    const panelOpenCloseQueued = await execute('qa.resizeDuringReply("panel-queued", [900, 440], 900, true)')
    const shortEarlier = await execute('qa.openShortFirstPageWithEarlier()')
    const subagentPanelResize = await execute('qa.resizeDuringReply("subagent-panel-resize", [650, 230, 180], 810)')
    if (process.env.MOUSSE_THREAD_OPEN_BLANK_CAPTURE) writeFileSync(process.env.MOUSSE_THREAD_OPEN_BLANK_CAPTURE, (await window.webContents.capturePage()).toPNG())
    await execute('qa.unmount()')
    writeFileSync(join(directory, 'evidence.json'), JSON.stringify({ opens, reopened, newestPart, newestPartOpening, longPrompt, subagent, shortEarlier, panelOpenClose, panelOpenCloseQueued, subagentPanelResize, pageErrors: await execute('qa.errors()'), rendererErrors }))
  } finally {
    window.destroy()
    server.close()
  }
}
main().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
