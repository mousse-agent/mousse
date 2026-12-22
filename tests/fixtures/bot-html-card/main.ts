import { app, BrowserWindow, netLog, session } from 'electron'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { namesIn } from '../pageCalls'
import { HOSTILE } from './source'

/**
 * An HTML card drawn by the real component in a real window: an ordinary one, one too wide for its chat, one that tries
 * to run, to be used and to ask for things, and ones that hang or break their page. Chromium's own network log is the
 * witness of what was asked for: all names end in `.invalid`, so nothing is ever really reached. A page nothing guards
 * gets the same source, so the log is known to show it.
 */
const directory = process.env.MOUSSE_BOT_HTML_CARD_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 50_000).unref()
const delay = (ms: number) => new Promise((done) => setTimeout(done, ms))

/** What is in the card, asked in its own frame: `width` and `height` are the frame's, and each box is in it. */
const INSIDE = `(() => {
  const box = (at) => { const element = document.querySelector(at); if (!element) return null; const { left, top, width, height } = element.getBoundingClientRect(); return { left, top, width, height } }
  const all = [...document.body.querySelectorAll('*')], style = (at) => document.querySelector(at) && getComputedStyle(document.querySelector(at))
  const letters = (letter) => { const word = document.createElement('span'); word.textContent = letter.repeat(20); document.body.append(word); const { width } = word.getBoundingClientRect(); word.remove(); return width }
  return {
    mode: document.compatMode, colour: getComputedStyle(document.body).color, scheme: getComputedStyle(document.documentElement).colorScheme,
    tags: [...new Set(all.map((element) => element.localName))].sort(), attributes: [...new Set(all.flatMap((element) => element.getAttributeNames()))].sort(),
    words: document.body.innerText.split('\\n').map((line) => line.trim()).filter(Boolean),
    photo: document.querySelector('#photo')?.naturalWidth, paper: style('.paper')?.backgroundImage.slice(0, 9) ?? null,
    bar: box('#bar'), joined: document.querySelector('#joined')?.colSpan, fades: style('.fades')?.opacity ?? null, label: box('.label'),
    letters: [letters('i'), letters('m')], ran: globalThis.ran ?? 0, app: typeof globalThis.mousse
  }
})()`
/** Where `words` are in the card. */
const AT = (words: string) => `(() => {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT), range = document.createRange()
  for (let node = walker.nextNode(); node; node = walker.nextNode()) if (node.textContent.includes(${JSON.stringify(words)}) && node.parentElement.localName !== 'style') { range.selectNodeContents(node); break }
  const { left, top, height } = range.getBoundingClientRect(); return { x: left + 4, y: top + height / 2 }
})()`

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
  const open = async (partition?: string) => {
    const window = new BrowserWindow({ show: false, width: 900, height: 700, useContentSize: true, webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true, ...(partition ? { session: session.fromPartition(partition) } : {}) } })
    await window.loadURL(home)
    return { window, execute: <T,>(code: string) => window.webContents.executeJavaScript(code) as Promise<T> }
  }
  const settle = () => delay(250)
  const { window, execute } = await open()
  // Each with a session, and so a process for its cards, of its own.
  const bad = await Promise.all(['endless', 'breaks'].map(async (name) => ({ name, ...(await open(name)) })))
  const control = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition('control'), contextIsolation: true, nodeIntegration: false, sandbox: true } })
  const card = () => window.webContents.mainFrame.frames[0]!
  const drawn = async () => ({ ...(await execute<object>('qa.placed()')), ...((await card().executeJavaScript(INSIDE)) as object) })
  try {
    const stalls = Promise.all(bad.map(async ({ name, execute }) => {
      await execute(`qa.render('${name}', 600)`)
      const early = await execute('qa.words()')
      const stall = await execute('qa.stall(11000)')
      return [name, { early, stall, words: await execute('qa.words()'), errors: await execute('qa.errors()') }]
    }))

    window.webContents.debugger.attach('1.3')
    await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    // Motion on, so a card's own animations would run if they could.
    await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })

    // First of all, while the window has read no font for its cards yet.
    await execute('qa.pair()')
    await delay(1_000)
    const pair = async () => ({ frames: await execute('qa.frames()'), room: await execute('qa.room()'), line: await card().executeJavaScript('document.documentElement.scrollWidth'), photo: await card().executeJavaScript('document.images[0].width'), ...(await execute<object>('qa.rests(500)')) })
    evidence.pair = await pair()
    await execute("qa.resizeFont('20px')")
    await settle()
    evidence.larger = await pair()
    await execute("qa.resizeFont('')")
    const blank: Record<string, unknown> = {}
    for (const name of ['foot', 'picture']) {
      await execute(`qa.render('${name}', 600)`)
      await settle()
      blank[name] = { words: await execute('qa.words()'), frames: await execute('qa.frames()') }
    }
    evidence.blank = blank
    await execute('qa.forget()')
    await execute("qa.render('fixed', 600)")
    await settle()
    evidence.fixed = await drawn()
    await execute("qa.render('layout', 600)")
    await delay(1_000)
    evidence.layout = await drawn()
    evidence.shown = await execute('qa.asked()')
    evidence.apart = card().osProcessId !== window.webContents.mainFrame.osProcessId
    evidence.reach = await execute('qa.reach()')
    await execute('qa.recolour()')
    await settle()
    evidence.recoloured = await drawn()
    await execute('qa.move()')
    await delay(500)
    evidence.moved = await drawn()

    // Below the chat's edge, where its frame is not painted, it still has its height.
    await execute("qa.render('wide', 600, 3000)")
    await delay(500)
    evidence.below = await execute('qa.placed()')
    await execute("qa.render('follows', 600)")
    await execute("qa.render('wide', 600)")
    await delay(500)
    evidence.wide = await drawn()
    await execute('qa.resize(300)')
    await delay(500)
    evidence.narrowed = await drawn()
    await execute("qa.render('follows', 600)")
    await delay(2_000)
    evidence.follows = await execute('qa.rests(500)')

    await netLog.startLogging(log, { captureMode: 'everything' })
    await execute("qa.render('hostile', 600)")
    await delay(500)
    evidence.hostile = await drawn()
    const at = async (words: string) => {
      const { frame } = await execute<{ frame: { left: number; top: number } }>('qa.placed()')
      const { x, y } = (await card().executeJavaScript(AT(words))) as { x: number; y: number }
      return { x: Math.round(frame.left + x), y: Math.round(frame.top + y) }
    }
    // A press on what was a link and a button, a key and Tab, and the wheel: all the chat's.
    for (const words of ['Open the shop', 'Buy now']) {
      const { x, y } = await at(words)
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
    const { x, y } = await at('words')
    window.webContents.sendInputEvent({ type: 'mouseWheel', x, y, deltaX: 0, deltaY: -120, canScroll: true })
    await settle()
    evidence.scrolled = await execute('qa.scrolled()')
    evidence.heard = await execute('qa.heard()')
    // The control is given longer than a refresh waits, and the card all that time too.
    await control.loadURL(`${home}/control`)
    await control.webContents.executeJavaScript(`document.open();document.write(${JSON.stringify(HOSTILE.replaceAll('.invalid', '-control.invalid').replaceAll('here.png', 'control.png'))});document.close()`)
    await delay(2_000)
    evidence.askedFor = await execute('qa.asked()')
    evidence.errors = await execute('qa.errors()')
    evidence.ran = await execute('window.ran ?? 0')
    evidence.at = [window.webContents.getURL() === `${home}/`, card().url]
    evidence.askedHere = asked
    evidence.bad = Object.fromEntries(await stalls)
    await Promise.all([execute, ...bad.map((one) => one.execute)].map((run) => run('qa.unmount()')))
  } finally {
    for (const { window } of bad) window.destroy()
    window.destroy()
    control.destroy()
    server.close()
    if (netLog.currentlyLogging) await netLog.stopLogging()
  }
  evidence.names = namesIn(readFileSync(log, 'utf8'))
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence))
  app.exit(0)
}
main().catch((error) => { console.error(error); app.exit(1) })
