import { app, BrowserWindow } from 'electron'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const directory = process.env.MOUSSE_BOT_REMINDER_ROWS_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 60000).unref()
const delay = (ms: number) => new Promise(done => setTimeout(done, ms))
const WIDTH = 900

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
  const window = new BrowserWindow({ show: false, width: WIDTH, height: 900, useContentSize: true, webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true } })
  const rendererErrors: string[] = []
  window.webContents.on('console-message', event => { if (event.level === 'error') rendererErrors.push(event.message) })
  const execute = async <T,>(code: string): Promise<T> => {
    try { return await window.webContents.executeJavaScript(code) }
    catch (error) { throw new Error(`Renderer script failed: ${code}; ${String(error)}; ${rendererErrors.join(';')}`, { cause: error }) }
  }
  // A few frames, and the rows' fade (.12s) done.
  const settle = async () => { await execute('qa.frames(4)'); await delay(180) }
  const pointer = (x: number, y: number) => window.webContents.sendInputEvent({ type: 'mouseMove', x, y })
  const capture = async (name: string) => { if (process.env.MOUSSE_BOT_REMINDER_ROWS_CAPTURE) writeFileSync(join(directory, `${name}.png`), (await window.webContents.capturePage()).toPNG()) }
  try {
    await window.loadURL(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    for (let index = 0; index < 150 && !(await execute<boolean>('Boolean(window.qa)')); index++) await delay(20)
    await execute('qa.load()')
    await execute(`qa.render(${WIDTH})`)
    let ready = false
    for (let index = 0; index < 250 && !ready; index++) {
      ready = await execute<boolean>('qa.ready()')
      if (!ready) await delay(20)
    }
    if (!ready) throw new Error('The bot chat never rendered its reminder rows')
    await settle()
    pointer(WIDTH - 4, 4)
    await settle()
    await capture('rest')
    const times = await execute('qa.times()')
    const rest = await execute<Array<Record<string, unknown>>>('qa.rows()')
    const wordsLeft = await execute<number>('qa.wordsLeft()')
    const bubbleBefore = await execute<number>('qa.bubbleHeight("m2")')
    // A real pointer on each row, then off it: the row lights, its buttons show, its height and its reply's stay.
    const hover: Array<Record<string, unknown>> = []
    for (let index = 0; index < rest.length; index++) {
      const { x, y } = await execute<{ x: number; y: number }>(`qa.rowPoint(${index})`)
      pointer(x, y)
      await settle()
      if (index === 0) await capture('hover-soon')
      hover.push({ ...(await execute<Array<Record<string, unknown>>>('qa.rows()'))[index], bubble: await execute<number>('qa.bubbleHeight("m2")') })
      pointer(WIDTH - 4, 4)
      await settle()
    }
    const after = await execute('qa.rows()')
    // The countdown ticks: a second later it says less.
    await delay(1100)
    const ticked = await execute('qa.rows()')
    const filled = await execute<number>('qa.fill()')
    await settle()
    await capture('filled')
    const wrapped = await execute('qa.times()')
    writeFileSync(join(directory, 'evidence.json'), JSON.stringify({ times, rest, wordsLeft, bubbleBefore, hover, after, ticked, filled, wrapped, pageErrors: await execute('qa.errors()'), rendererErrors }))
    await execute('qa.unmount()')
  } finally {
    window.destroy()
    server.close()
  }
}
main().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
