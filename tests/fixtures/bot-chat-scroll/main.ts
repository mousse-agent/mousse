import { app, BrowserWindow } from 'electron'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const directory = process.env.MOUSSE_BOT_CHAT_SCROLL_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 70000).unref()
const delay = (ms: number) => new Promise(done => setTimeout(done, ms))

type View = { top: number; fromEnd: number; jump: string | null; rows: number; lit: string[] }
type Spot = { top: number | null }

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
    for (let index = 0; index < 400; index++) {
      if (await execute<boolean>(code)) return
      await execute('qa.frames(1)')
    }
    throw new Error(`Never: ${what}`)
  }
  const settle = async () => { await execute('qa.frames(6)'); await delay(150); await execute('qa.frames(2)') }
  const view = () => execute<View>('qa.view()')
  // Real input, as the reader's: a click and a wheel turn.
  const input = window.webContents.debugger
  const click = async (selector: string) => {
    const { x, y } = await execute<{ x: number; y: number }>(`qa.point(${JSON.stringify(selector)})`)
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'] as const) await input.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
  }
  const wheel = async (deltaY: number) => {
    const { x, y } = await execute<{ x: number; y: number }>('qa.middle()')
    await input.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY })
  }
  /**
   * Turns the wheel while the chat scrolls smoothly after `start`, and returns where the chat was as the wheel reached
   * it: it goes on scrolling between any look from here and the wheel's arrival.
   */
  const wheelOnTheWay = async (deltaY: number, start: () => Promise<unknown>) => {
    const moves = execute('qa.moves()')
    await start()
    await moves
    await wheel(deltaY)
    return execute<View>('qa.wheeled()')
  }
  try {
    // Motion on, against the test app's reduced motion, so Go to latest and a landing scroll smoothly over frames.
    await window.loadURL(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    input.attach('1.3')
    await input.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    for (let index = 0; index < 150 && !(await execute<boolean>('Boolean(window.qa)')); index++) await delay(20)
    await execute('qa.load()')
    await until('qa.ready()', 'the chat drew its newest message')
    await settle()
    const opened = await view()

    // A reply streams until it is far taller than the chat: the chat stops at its first line and stays there.
    await execute('qa.stream()')
    await until('qa.live().height > 1600', 'the reply grew taller than the chat')
    const tall: Spot[] = []
    for (let index = 0; index < 20; index++) {
      tall.push(await execute<Spot>('qa.live()'))
      await execute('qa.frames(1)')
    }
    const stopped = await view()
    // Posted, the reply is the live bubble's own element, and it keeps its place.
    await execute('qa.post()')
    await until('Boolean(document.querySelector(\'[data-message-id="m161"]\'))', 'the reply was posted')
    await settle()
    const posted = await execute<{ same: boolean; top: number | null }>('qa.posted()')
    const postedView = await view()

    // The bubble grows to the posted words; until then its last lines, the fold's button among them, show under the composer.
    await until('!document.querySelector(\'[data-turn-key="m161"] .is-easing\')', 'the posted reply grew to its full height')
    // Read down into the long reply and fold it from below: it comes back into view with its first line.
    await execute('qa.toToggle("m161")')
    await settle()
    const readInto = await execute<{ same: boolean; top: number | null }>('qa.posted()')
    await click('[data-turn-key="m161"] .bot-message-fold-toggle')
    await settle()
    const folded = await execute<{ same: boolean; top: number | null }>('qa.posted()')
    // The fold eases shut; the chat holds the reply's first line the whole way.
    await delay(1200)
    await settle()
    const foldedLater = await execute<{ same: boolean; top: number | null }>('qa.posted()')

    // Go to latest scrolls smoothly; a wheel turn on the way stops it where the reader is, and it stays there.
    await execute('qa.scroll(1500)')
    await settle()
    const heading = await wheelOnTheWay(-200, () => click('.bot-jump'))
    await settle()
    await delay(400)
    const stoppedEnd = await view()
    await execute('qa.frames(20)')
    const stayedEnd = await view()

    // Near the top, the older page and a new reply arrive together: the row the reader looks at stays where it was.
    await execute('qa.holdOlder()')
    await execute('qa.scroll(30)')
    await settle()
    const before = await execute<{ id: string; top: number } | null>('qa.anchor()')
    await execute('qa.appendAndRelease()')
    await until('Boolean(document.querySelector(\'[data-turn-key="m110"]\'))', 'the older page was drawn')
    await settle()
    const after = await execute<number | null>(`qa.topOf(${JSON.stringify(before?.id ?? '')})`)
    const both = await view()

    // A landing on a message far below: a wheel turn while it scrolls there stops it, and the message is not lit.
    const jumping = await wheelOnTheWay(-200, () => execute('qa.open("m158")'))
    // Whether it lit at any moment after the wheel.
    let lit = false
    for (let index = 0; index < 90; index++) {
      if ((await view()).lit.length) lit = true
      await execute('qa.frames(1)')
    }
    await delay(300)
    const landed = await view()
    await execute('qa.frames(20)')
    const stayedLanding = await view()

    // With motion off, Go to latest is at the end at once; there only the newest rows are drawn again.
    await execute('qa.speed("off")')
    await click('.bot-jump')
    await execute('qa.frames(2)')
    const reduced = await view()
    await settle()
    const windowed = await view()

    // At the end, a landing on the newest message (already in view) and one on a message that is gone leave the chat
    // following its end: no Go to latest, and the next reply is followed.
    await execute('qa.open("m162")')
    await until('qa.view().lit.length > 0', 'the newest message lit')
    await settle()
    const landedAtEnd = await view()
    await execute('qa.reply(163, 16)')
    await until('Boolean(document.querySelector(\'[data-message-id="m163"]\'))', 'the next reply was drawn')
    await settle()
    const followedAfterLanding = await view()
    // That reply's steps, opened: with them it is taller than the chat. Then closed.
    await click('[data-turn-key="m163"] .bot-worked')
    await settle()
    const stepsOpen = await execute<{ reply: number; time: number; end: number; chat: number }>('qa.steps("m163")')
    await click('[data-turn-key="m163"] .bot-worked')
    await settle()
    const stepsClosed = await view()
    await execute('qa.open("m9999")')
    await delay(1500)
    await settle()
    const failedAtEnd = await view()
    await execute('qa.reply(164)')
    await until('Boolean(document.querySelector(\'[data-message-id="m164"]\'))', 'the reply after the failed landing was drawn')
    await settle()
    const followedAfterFailed = await view()

    // A long message of the owner's, full of quotes, folds: the chat ends where it does under any message.
    const belowReply = await execute<number>('qa.belowLast()')
    await execute('qa.ownerQuotes(165)')
    await until('Boolean(document.querySelector(\'[data-turn-key="m165"] .bot-message-fold-body.is-folded\'))', 'the long message folded')
    await settle()
    const belowQuotes = await execute<number>('qa.belowLast()')

    // Typing three lines in the composer while at the end keeps the chat at its end, without Go to latest.
    await click('.bot-input-area textarea')
    for (let index = 0; index < 20 && (await execute<number>('qa.composerHeight()')) < 88; index++) {
      await input.sendCommand('Input.insertText', { text: 'a'.repeat(40) })
      await execute('qa.frames(3)')
    }
    await settle()
    const typedWrap = await view()
    const typedWrapHeight = await execute<number>('qa.composerHeight()')
    await input.sendCommand('Input.insertText', { text: 'a'.repeat(12) })
    await settle()
    const typedOnThreeLines = await view()

    // With motion on, a new reply at the end glides the chat there.
    await execute('qa.speed("normal")')
    await settle()
    const glided = await execute<number[]>('qa.replyByFrame(166)')
    const glidedView = await view()
    const grown = await execute<Array<{ shows: number; top: number }>>('qa.postedAsItGrows(167)')
    const measured = await execute<{ tops: number[]; measured: number }>('qa.measuredAsItGlides(169)')
    const sent = await execute<number[]>('qa.replyByFrame(170, true)')
    await settle()
    const boxed = await execute<number[]>('qa.drawnAsTheBoxGrows(171)')
    await settle()

    // The owner types a message and presses Enter `up` px above the chat's end; the bot types, then answers.
    const sendFrom = async (up: number, seq: number, grown = 0) => {
      await execute(`qa.tall(${760 - grown})`)
      await settle()
      const at = await view()
      await execute(`qa.scroll(${at.top + at.fromEnd - up})`)
      await settle()
      await execute('qa.tall(760)')
      await settle()
      const row = (await execute<{ id: string; top: number }>('qa.anchor()'))
      const place = () => execute<number | null>(`qa.topOf(${JSON.stringify(row.id)})`)
      await execute(`qa.sending(${seq})`)
      await click('.bot-input-area textarea')
      await input.sendCommand('Input.insertText', { text: 'And the second drive?' })
      for (const type of ['keyDown', 'keyUp'] as const) await input.sendCommand('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) })
      await until(`Boolean(document.querySelector('[data-message-id="m${seq}"]'))`, 'the message was sent')
      await settle()
      const sent = { place: await place(), view: await view() }
      await execute(`qa.typing("act${seq}")`)
      await settle()
      const typing = { place: await place(), view: await view() }
      await execute(`qa.reply(${seq + 1})`)
      await until(`Boolean(document.querySelector('[data-message-id="m${seq + 1}"]'))`, 'the answer was drawn')
      await execute('qa.rest()')
      return { before: row.top, sent, typing, answered: { place: await place(), view: await view() } }
    }
    const sentScrolledUp = await sendFrom(700, 172)
    const sentNearEnd = await sendFrom(30, 174)
    // Scrolled up, then the chat grew taller, which left its end 30 px away.
    const sentAsItGrew = await sendFrom(90, 176, 60)

    const pageErrors = await execute<string[]>('qa.errors()')
    const landing = { jumping, lit }
    await execute('qa.unmount()')
    writeFileSync(join(directory, 'evidence.json'), JSON.stringify({ opened, tall, stopped, posted, postedView, readInto, folded, foldedLater, heading, stoppedEnd, stayedEnd, before, after, both, landed, landing, stayedLanding, reduced, windowed, landedAtEnd, followedAfterLanding, stepsOpen, stepsClosed, failedAtEnd, followedAfterFailed, belowReply, belowQuotes, typedWrap, typedWrapHeight, typedOnThreeLines, glided, glidedView, grown, measured, sent, boxed, sentScrolledUp, sentNearEnd, sentAsItGrew, pageErrors, rendererErrors }))
  } finally {
    window.destroy()
    server.close()
  }
}
main().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
