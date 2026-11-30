import { app, BrowserWindow } from 'electron'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const directory = process.env.MOUSSE_BOT_LIST_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
// No GPU: the bot faces cannot draw in 3D, so they show their flat drawing, the fallback this test measures.
runWithoutGpu({ app, BrowserWindow })
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 40000).unref()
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
  const window = new BrowserWindow({ show: false, width: 600, height: 700, useContentSize: true, webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true } })
  const rendererErrors: string[] = []
  window.webContents.on('console-message', event => { if (event.level === 'error') rendererErrors.push(event.message) })
  const execute = async <T,>(code: string): Promise<T> => {
    try { return await window.webContents.executeJavaScript(code) }
    catch (error) { throw new Error(`Renderer script failed: ${code}; ${String(error)}; ${rendererErrors.join(';')}`, { cause: error }) }
  }
  const settle = async () => { await execute('qa.frames(4)'); await delay(100) }
  try {
    await window.loadURL(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    for (let index = 0; index < 150 && !(await execute<boolean>('Boolean(window.qa)')); index++) await delay(20)
    await execute('qa.load()')
    let ready = false
    for (let index = 0; index < 250 && !ready; index++) {
      ready = await execute<boolean>('qa.ready()')
      if (!ready) await delay(20)
    }
    if (!ready) throw new Error('The Bots list never rendered its bots')
    await settle()
    const open = await execute('qa.measure()')
    const restingBadge = await execute('qa.remoteBadge()')
    const row = await execute<{ left: number; top: number; height: number }>('qa.remoteRow()')
    window.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(row.left + 50), y: Math.round(row.top + row.height / 2) })
    await settle()
    const hoveredBadge = await execute('qa.remoteBadge()')
    window.webContents.sendInputEvent({ type: 'mouseMove', x: 400, y: 10 })
    await execute('qa.focusRemotePin()')
    await settle()
    const focusedBadge = await execute('qa.remoteBadge()')
    await execute('qa.fold("Bots")')
    await settle()
    const botsFolded = await execute('qa.measure()')
    await execute('qa.fold("Bots")')
    await execute('qa.fold("Groups")')
    await settle()
    const groupsFolded = await execute('qa.measure()')
    writeFileSync(join(directory, 'evidence.json'), JSON.stringify({ open, botsFolded, groupsFolded, restingBadge, hoveredBadge, focusedBadge, pageErrors: await execute('qa.errors()'), rendererErrors }))
  } finally {
    window.destroy()
    server.close()
  }
}
main().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
