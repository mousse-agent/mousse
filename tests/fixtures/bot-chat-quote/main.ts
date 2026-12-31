import { app, BrowserWindow } from 'electron'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const directory = process.env.MOUSSE_BOT_CHAT_QUOTE_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 50000).unref()
const delay = (ms: number) => new Promise(done => setTimeout(done, ms))

type View = { words: string | null; message: string | null; before: string | null; inView: boolean; lit: Array<string | null>; top: number; toast: boolean }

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
    throw new Error(`Never: ${what}; ${JSON.stringify(await execute('qa.view()'))}; ${JSON.stringify(await execute('qa.errors()'))}`)
  }
  const view = () => execute<View>('qa.view()')
  try {
    await window.loadURL(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    for (let index = 0; index < 150 && !(await execute<boolean>('Boolean(window.qa)')); index++) await delay(20)
    await execute('qa.load()')
    await until('qa.ready()', 'the chat drew its newest message')
    await execute('qa.frames(4)')
    window.webContents.debugger.attach('1.3')
    // Whatever this computer is set to: the scroll there and the blink run.
    await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    const click = async (selector: string) => {
      await until(`qa.point(${JSON.stringify(selector)}) !== null`, `${selector} is shown`)
      const { x, y } = await execute<{ x: number; y: number }>(`qa.point(${JSON.stringify(selector)})`)
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'] as const) await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    }
    /** Selects the words and presses Reply in the bar beside them. */
    const reply = async (id: string, words: string, nth = 0) => {
      await execute(`qa.select(${JSON.stringify(id)}, ${JSON.stringify(words)}, ${nth})`)
      await click('.selection-action[aria-label="Reply to the selected text"]')
      await until('document.activeElement?.matches(".composer-input")', 'the composer took the focus back')
      await execute('qa.frames(2)')
    }
    const pillOf = (message: string, nth = 1) => `[data-message-id="${message}"] .bot-you-bubble button.sent-quote-pill:nth-of-type(${nth})`
    /** Clicks a quote in a sent message at the chat's end and reads what is lit once something is. */
    const jump = async (selector: string) => {
      await until('qa.view().words === null && qa.view().lit.length === 0', 'nothing is lit any more')
      await execute('qa.toEnd()')
      await click(selector)
      await until('qa.view().words !== null || qa.view().lit.length > 0', 'the quote lit something')
      return view()
    }

    // One draft that quotes the same words from three places: twice in m140, once in m156, the last with the spaces beside
    // them, as a loose drag takes them.
    await reply('m140', 'retry the build', 1)
    await execute('qa.typed("this one?")')
    await reply('m140', 'retry the build', 0)
    await reply('m156', ' retry the build ')
    const draft = await execute<string>('qa.draft()')
    await execute('qa.send()')
    await until('qa.pills() === 3', 'the three quotes of the sent message can be clicked')
    const sent = await execute<unknown[]>('qa.sent()')
    const second = await jump(pillOf('m161'))
    const again = await jump(pillOf('m161'))
    const first = await jump('[data-message-id="m161"] .bot-you-bubble button.sent-quote-pill:nth-last-of-type(2)')
    const other = await jump('[data-message-id="m161"] .bot-you-bubble button.sent-quote-pill:last-of-type')

    // Its words are on screen with the quote, not in the middle: they light where they are.
    await until('qa.view().words === null', 'nothing is lit any more')
    await execute('qa.toEnd()')
    const nearEnd = await view()
    await click('[data-message-id="m161"] .bot-you-bubble button.sent-quote-pill:last-of-type')
    await until('qa.view().words !== null', 'the words on screen lit')
    const near = await view()

    // A quote nothing knows the place of: its words are in a message of the page above those loaded. The rows above
    // that one join the chat too, and leave it where it is.
    await execute('qa.legacy("> paper boat\\n\\nwhich desk?")')
    await until('qa.pills() === 4', 'the older quote shows')
    const older = await jump(pillOf('m162'))
    await until('Boolean(document.querySelector(\'[data-message-id="m61"]\'))', 'the rows above it were drawn')
    await execute('qa.frames(4)')
    const settled = await view()
    // One whose words are in the chat's second message.
    await execute('qa.legacy("> copper kettle\\n\\nthat one")')
    await until('qa.pills() === 5', 'the oldest quote shows')
    const oldest = await jump(pillOf('m163'))
    // The words are past a long message's fold, which opens.
    await execute('qa.legacy("> silver lantern\\n\\nwhat is it?")')
    await until('qa.pills() === 6', 'the quote of folded words shows')
    const folded = await jump(pillOf('m164'))
    // Already on screen: nothing moves.
    await execute('qa.legacy("> what is it?\\n\\na lamp")')
    await until('qa.pills() === 7', 'the quote of the message above shows')
    await until('qa.view().words === null', 'nothing is lit any more')
    await execute('qa.toEnd()')
    const resting = await view()
    await click(pillOf('m165'))
    await until('qa.view().words !== null || qa.view().lit.length > 0', 'the message above lit')
    const visible = await view()
    // Words no message holds: the chat stays where it is, and says so.
    await execute('qa.legacy("> purple submarine\\n\\nwhere?")')
    await until('qa.pills() === 8', 'the quote of no message shows')
    await until('qa.view().words === null && qa.view().lit.length === 0', 'nothing is lit any more')
    await execute('qa.toEnd()')
    const before = await view()
    await click(pillOf('m166'))
    await until('qa.view().toast', 'the app said the message is gone')
    const missing = await view()
    // With motion off the landing is at once and the words are lit, still, until they go out.
    if (!await execute<boolean>('qa.still()')) throw new Error('Motion is still on.')
    const still = await jump(pillOf('m161'))
    const pageErrors = await execute<string[]>('qa.errors()')
    await execute('qa.unmount()')
    writeFileSync(join(directory, 'evidence.json'), JSON.stringify({ draft, sent, second, again, first, other, nearEnd, near, older, settled, oldest, folded, resting, visible, before, missing, still, pageErrors, rendererErrors }))
  } finally {
    window.destroy()
    server.close()
  }
}
main().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
