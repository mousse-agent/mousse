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
const NARROW = 440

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
  const on = async (id: string, selector: string, index = 0) => { const { x, y } = await execute<{ x: number; y: number }>(`qa.point(${JSON.stringify(id)}, ${JSON.stringify(selector)}, ${index})`); pointer(x, y); return { x, y } }
  const press = async (id: string, selector: string, index = 0) => {
    const at = await on(id, selector, index)
    for (const type of ['mouseDown', 'mouseUp'] as const) window.webContents.sendInputEvent({ type, ...at, button: 'left', clickCount: 1 })
    await settle()
    await execute('qa.still()')
    pointer(WIDTH - 4, 4)
    await settle()
  }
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
    await capture('closed')
    const times = await execute('qa.times()')
    const closed = await execute<unknown[]>('qa.rows()')
    await press('m2', '.bot-reminders-toggle')
    await capture('open')
    const rest = await execute<Array<Record<string, unknown>>>('qa.rows()')
    const wordsLeft = await execute<number>('qa.wordsLeft()')
    const bubbleBefore = await execute<number>('qa.bubbleHeight("m2")')
    // A real pointer on each row, then off it: its buttons show, its height and its reply's stay.
    const hover: Array<Record<string, unknown>> = []
    for (let index = 0; index < rest.length; index++) {
      await on('m2', '.bot-reminder-name', index)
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
    // One reminder's words, then the reply's steps, both inside what the line opened.
    await press('m2', '.bot-reminder-name', 1)
    const worded = await execute('qa.rows()')
    await capture('words')
    await press('m2', '.bot-reminders-worked .bot-worked')
    const steps = await execute('qa.steps("m2")')
    await press('m2', '.bot-reminders-toggle')
    const shut = await execute<unknown[]>('qa.rows()')
    await press('m7', '.bot-reminders-toggle')
    const changes = await execute('qa.rows("m7")')
    await capture('changes')
    // The same reply in a narrow chat, as with a side panel open.
    await execute(`qa.render(${NARROW})`)
    await settle()
    const narrow = await execute('qa.crowded("m7")')
    await capture('narrow')
    await execute(`qa.render(${WIDTH})`)
    await settle()
    const wide = await execute('qa.crowded("m7")')
    const filled = await execute<number>('qa.fill()')
    await settle()
    await capture('filled')
    const wrapped = await execute('qa.times()')
    writeFileSync(join(directory, 'evidence.json'), JSON.stringify({ times, closed: closed.length, rest, worded, steps, shut: shut.length, changes, narrow, wide, wordsLeft, bubbleBefore, hover, after, ticked, filled, wrapped, pageErrors: await execute('qa.errors()'), rendererErrors }))
    await execute('qa.unmount()')
  } finally {
    window.destroy()
    server.close()
  }
}
main().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
