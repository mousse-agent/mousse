import { app, BrowserWindow } from 'electron'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { THEME_OPTIONS } from '../../../src/shared/settings'

const directory = process.env.MOUSSE_CODE_BLOCK_COPY_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 40000).unref()
const delay = (ms: number) => new Promise(done => setTimeout(done, ms))

/** Code blocks each case's reply renders. */
const BLOCKS: Record<string, number> = { only: 1, sequence: 3, list: 1, quote: 1, streaming: 2 }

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
    const cases: Record<string, unknown> = {}
    const words: Record<string, unknown> = {}
    for (const name of Object.keys(BLOCKS)) {
      await execute(`qa.show(${JSON.stringify(name)})`)
      let ready = false
      for (let index = 0; index < 250 && !ready; index++) {
        ready = await execute<boolean>(`qa.ready(${BLOCKS[name]})`)
        if (!ready) await delay(20)
      }
      if (!ready) throw new Error(`Code blocks of "${name}" never rendered their copy buttons`)
      await execute('qa.frames(3)')
      cases[name] = await execute('qa.measure()')
      if (name === 'sequence') {
        for (const { id } of THEME_OPTIONS) words[id] = await execute(`document.documentElement.dataset.theme = ${JSON.stringify(id)}; qa.lightness()`)
        await execute("document.documentElement.dataset.theme = 'dark'")
      }
      if (process.env.MOUSSE_CODE_BLOCK_COPY_CAPTURE === name) {
        writeFileSync(join(directory, `${name}.png`), (await window.webContents.capturePage()).toPNG())
      }
    }
    await execute('qa.unmount()')
    writeFileSync(join(directory, 'evidence.json'), JSON.stringify({ cases, words, pageErrors: await execute('qa.errors()'), rendererErrors }))
  } finally {
    window.destroy()
    server.close()
  }
}
main().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
