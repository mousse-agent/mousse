import { app, BrowserWindow } from 'electron'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const directory = process.env.MOUSSE_BOT_CHAT_PIN_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 50000).unref()
const delay = (ms: number) => new Promise(done => setTimeout(done, ms))

type View = { top: number; fromEnd: number; clientHeight: number; latestInView: boolean; replyHeight: number; cards: number; drawn: number }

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
  const window = new BrowserWindow({ show: false, width: 1000, height: 760, useContentSize: true, webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true } })
  const rendererErrors: string[] = []
  window.webContents.on('console-message', event => { if (event.level === 'error') rendererErrors.push(event.message) })
  const execute = async <T,>(code: string): Promise<T> => {
    try { return await window.webContents.executeJavaScript(code) }
    catch (error) { throw new Error(`Renderer script failed: ${code}; ${String(error)}; ${rendererErrors.join(';')}`, { cause: error }) }
  }
  const until = async (code: string, what: string) => {
    for (let index = 0; index < 300; index++) {
      if (await execute<boolean>(code)) return
      await execute('qa.frames(1)')
    }
    throw new Error(`Never: ${what}`)
  }
  const settle = async () => { await execute('qa.frames(6)'); await delay(150); await execute('qa.frames(2)') }
  try {
    await window.loadURL(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    for (let index = 0; index < 150 && !(await execute<boolean>('Boolean(window.qa)')); index++) await delay(20)
    await execute('qa.load()')
    await until('qa.ready()', 'the chat drew its newest reply')
    await settle()
    // The chat opened at its end, before the worker's approvals were read.
    const opened = await execute<View>('qa.view()')
    // The approvals come in below the chat and take some of its height.
    await execute('qa.release(2)')
    await until('qa.view().cards === 2', 'both approvals showed')
    await settle()
    const approved = await execute<View>('qa.view()')
    // The newest reply grows after it was drawn.
    await execute('qa.grow()')
    await settle()
    const grown = await execute<View>('qa.view()')
    // A fold at the end: the chat stays at its end as it appears, and stays where the reader opened it.
    await execute('qa.fold()')
    await settle()
    const folded = await execute<View>('qa.view()')
    await execute('qa.openFold()')
    await settle()
    const unfolded = await execute<View>('qa.view()')
    // The approvals are answered elsewhere; the reader scrolls up, then new ones come in: they stay where they are.
    await execute('qa.pending(0)')
    await until('qa.view().cards === 0', 'the approvals were answered')
    await settle()
    await execute('qa.scroll(200)')
    await settle()
    const scrolled = await execute<View>('qa.view()')
    await execute('qa.pending(3)')
    await until('qa.view().cards === 3', 'the third approval showed')
    await settle()
    const stayed = await execute<View>('qa.view()')
    const pageErrors = await execute<string[]>('qa.errors()')
    await execute('qa.unmount()')
    writeFileSync(join(directory, 'evidence.json'), JSON.stringify({ opened, approved, grown, folded, unfolded, scrolled, stayed, pageErrors, rendererErrors }))
  } finally {
    window.destroy()
    server.close()
  }
}
main().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
