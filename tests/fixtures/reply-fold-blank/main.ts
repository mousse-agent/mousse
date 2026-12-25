import { app, BrowserWindow } from 'electron'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const directory = process.env.MOUSSE_REPLY_FOLD_BLANK_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 80000).unref()
const delay = (ms: number) => new Promise(done => setTimeout(done, ms))

/**
 * Where the reader is, what arrives, and whether the thread opened at its newest page with older messages above it
 * (the transcript is then anchored to its bottom). A long message steered into the running reply folds right after it
 * shows, and so does a long message full of quotes, steered or starting a turn; the rest are the same reply arriving, folding or starting a turn, as controls.
 */
const scenarios = [
  { at: 'end', change: 'steer-agent' },
  { at: 'end', change: 'steer-agent', earlier: true },
  { at: 'end', change: 'steer-own' },
  { at: 'end', change: 'steer-quotes' },
  { at: 'end', change: 'own-turn-quotes' },
  { at: 'end', change: 'show-less' },
  { at: 'end', change: 'agent-turn' },
  { at: 'end', change: 'turn-end-fold' },
  { at: 'end', change: 'turn-end-fold-queued' },
  { at: 'end', change: 'long-reply-then-end' },
  { at: 'near', change: 'steer-agent' },
  { at: 'near', change: 'long-reply-then-end' },
  { at: 'far', change: 'steer-agent' },
  { at: 'far', change: 'long-reply-then-end' },
]

/**
 * The pill above the composer opens, closes, comes and goes while the reader is up in the thread. Less far up than the
 * room that closes, the shorter transcript puts them on its end.
 */
const pillScenarios = [
  { from: 266, to: 50, up: 150 },
  { from: 266, to: 0, up: 150 },
  { from: 266, to: 50, up: 600 },
  { from: 50, to: 0, up: 300, returnsAt: 4 },
  { from: 0, to: 50, up: 300, returnsAt: 0 },
  { from: 0, to: 50, up: 300, returnsAt: 4 },
  { from: 0, to: 50, up: 300, leavesAt: 1, returnsAt: 4 },
]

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
    const runs: unknown[] = []
    for (const scenario of scenarios) runs.push({ scenario, ...(await execute<object>(`qa.run(${JSON.stringify(scenario)})`)) })
    // Motion on, against the test app's reduced motion: the room eases, and the reader can move while it does.
    window.webContents.debugger.attach('1.3')
    await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    const pillRuns: unknown[] = []
    for (const scenario of pillScenarios) pillRuns.push({ scenario, ...(await execute<object>(`qa.runPill(${JSON.stringify(scenario)})`)) })
    await execute('qa.unmount()')
    writeFileSync(join(directory, 'evidence.json'), JSON.stringify({ runs, pillRuns, pageErrors: await execute('qa.errors()'), rendererErrors }))
  } finally {
    window.destroy()
    server.close()
  }
}
main().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
