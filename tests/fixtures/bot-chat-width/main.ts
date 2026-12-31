import { app, BrowserWindow } from 'electron'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const directory = process.env.MOUSSE_BOT_CHAT_WIDTH_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 60000).unref()
const delay = (ms: number) => new Promise(done => setTimeout(done, ms))

/** The replies whose bubbles fill their width (the last two with a Steps button, one without its time), and the pane widths: narrow, and wide enough for the tools. */
const WIDE = ['m2', 'm4', 'm8', 'm9']
const NARROW = 600
const ROOMY = 1000
/** A wide window's chat, as the owner saw it, and two long status lines: prose, and one unbroken path. */
const WIDE_PANE = 1900
const STATUSES = {
  prose: "The existing docx doesn't have a logo in it. I'll try installing a small PDF library, or extend the docx builder and convert it with LibreOffice so the quote has the logo.",
  path: 'Moving /home/owner/.mousse/profiles/93102e05-b47d-43e6-9521-178d230e953c/bots/files/bot-06656a985448/attachments/2026-12-09/rfq_preview_with_a_very_long_name_that_does_not_break.png'
}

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
  const window = new BrowserWindow({ show: false, width: WIDE_PANE, height: 760, useContentSize: true, webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true } })
  const rendererErrors: string[] = []
  window.webContents.on('console-message', event => { if (event.level === 'error') rendererErrors.push(event.message) })
  const execute = async <T,>(code: string): Promise<T> => {
    try { return await window.webContents.executeJavaScript(code) }
    catch (error) { throw new Error(`Renderer script failed: ${code}; ${String(error)}; ${rendererErrors.join(';')}`, { cause: error }) }
  }
  // A few frames, and the tools' fade (.12s) done.
  const settle = async () => { await execute('qa.frames(4)'); await delay(150) }
  const pointer = (x: number, y: number) => window.webContents.sendInputEvent({ type: 'mouseMove', x, y })
  try {
    await window.loadURL(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    for (let index = 0; index < 150 && !(await execute<boolean>('Boolean(window.qa)')); index++) await delay(20)
    await execute('qa.load()')
    await execute(`qa.render(${NARROW})`)
    let ready = false
    for (let index = 0; index < 250 && !ready; index++) {
      ready = await execute<boolean>('qa.ready()')
      if (!ready) await delay(20)
    }
    if (!ready) throw new Error('The bot chat never rendered its messages')
    await settle()
    // A hidden offscreen page never has focus, so focus moves without its events: let it behave as a focused window.
    window.webContents.debugger.attach('1.3')
    await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    // Nothing hovered or focused: every reply's tools hidden.
    const hidden = await execute('qa.measure()')
    // A real pointer on each wide reply, then off it.
    const hover: Record<string, unknown> = {}
    for (const id of WIDE) {
      const { x, y } = await execute<{ x: number; y: number }>(`qa.point(${JSON.stringify(id)})`)
      pointer(x, y)
      await settle()
      hover[id] = await execute(`qa.measure(${JSON.stringify(id)})`)
      pointer(ROOMY - 4, 4)
      await settle()
    }
    const afterHover = await execute('qa.measure()')
    // The keyboard: Tab into each wide reply, in a fresh chat, through its tools to Copy and Reply.
    const keyboard: Record<string, { focused: boolean; reached: string[]; measured: Record<string, unknown> }> = {}
    for (const id of WIDE) {
      await execute(`qa.remount(${NARROW})`)
      await settle()
      const focused = await execute<boolean>(`qa.focusBefore(${JSON.stringify(id)})`)
      const reached: string[] = []
      const measured: Record<string, unknown> = {}
      for (let index = 0; index < 20 && !reached.includes('Reply'); index++) {
        window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' })
        window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' })
        await settle()
        const label = await execute<string | null>(`qa.focusedIn(${JSON.stringify(id)})`)
        if (label === null) break
        reached.push(label)
        if (label === 'Copy' || label === 'Reply') measured[label] = await execute(`qa.measure(${JSON.stringify(id)})`)
      }
      keyboard[id] = { focused, reached, measured }
    }
    // Tools left open (the focus in them) while the pane narrows. Focused in a fresh chat at the roomy width, where they need no move.
    await execute(`qa.remount(${ROOMY})`)
    await settle()
    await execute(`qa.focusCopy(${JSON.stringify(WIDE[1])})`)
    await settle()
    const roomy = await execute(`qa.measure(${JSON.stringify(WIDE[1])})`)
    await execute(`qa.render(${NARROW})`)
    await settle()
    const narrowed = await execute(`qa.measure(${JSON.stringify(WIDE[1])})`)
    if (process.env.MOUSSE_BOT_CHAT_WIDTH_CAPTURE) writeFileSync(join(directory, 'narrowed.png'), (await window.webContents.capturePage()).toPNG())
    // A wide reply's steps opened under its time, the pointer still on it: its tools inside the bubble cover no step.
    await execute(`qa.remount(${NARROW})`)
    await settle()
    const last = await execute<{ x: number; y: number }>(`qa.point(${JSON.stringify(WIDE.at(-1))})`)
    pointer(last.x, last.y)
    await settle()
    await execute(`qa.openSteps(${JSON.stringify(WIDE.at(-1))})`)
    await settle()
    const openedSteps = await execute(`qa.openedSteps(${JSON.stringify(WIDE.at(-1))})`)
    const openedMeasured = await execute(`qa.measure(${JSON.stringify(WIDE.at(-1))})`)
    pointer(ROOMY - 4, 4)
    // The first wide reply's reaction row, opened over the messages below it, then widened to every emoji.
    await execute(`qa.remount(${ROOMY})`)
    await settle()
    await execute(`qa.openReactions(${JSON.stringify(WIDE[0])})`)
    await settle()
    const quickReactions = await execute(`qa.hitReactions(${JSON.stringify(WIDE[0])})`)
    await execute(`qa.moreReactions(${JSON.stringify(WIDE[0])})`)
    await settle()
    const allReactions = await execute(`qa.hitReactions(${JSON.stringify(WIDE[0])})`)
    // A reply with an applet, in a fresh chat at each width.
    await execute('qa.addApplet()')
    await execute(`qa.remount(${NARROW})`)
    await settle()
    const appletNarrow = await execute('qa.applet()')
    await execute(`qa.remount(${ROOMY})`)
    await settle()
    const appletRoomy = await execute('qa.applet()')
    // The chat's turn running with a long status line beside the typing dots, prose and one long path, at each width: the
    // shimmer that crosses the words, one width either side of them, stays inside them.
    // Motion on for it (the window starts with the OS reduced-motion setting on), so the shimmer runs.
    await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    const typing: Record<string, unknown> = {}
    for (const [kind, status] of Object.entries(STATUSES)) {
      for (const px of [NARROW, WIDE_PANE]) {
        await execute(`qa.remount(${px})`)
        await execute(`qa.typing(${JSON.stringify(status)})`)
        let shown = false
        for (let index = 0; index < 150 && !shown; index++) {
          shown = await execute<string | null>('qa.status()') === status
          if (!shown) await delay(20)
        }
        // The shimmer held at points across its pass, both ends included.
        const samples: unknown[] = []
        let shimmers = 0
        for (let step = 0; step <= 10; step++) {
          shimmers = await execute<number>(`qa.shimmerAt(${step / 10})`)
          await execute('qa.frames(1)')
          samples.push(await execute('qa.measure()'))
        }
        typing[`${kind} at ${px}`] = { shown, shimmers, samples, notice: await execute('qa.notice()') }
        // For a picture: near the end of its pass, its band's box outlined in red, and the transcript scrolled as far
        // right as it goes, so any overflow shows (the window draws no scrollbars).
        if (process.env.MOUSSE_BOT_CHAT_WIDTH_CAPTURE) {
          await execute('qa.shimmerAt(0.9)')
          await execute(`(() => {
            const glint = document.querySelector('.bot-typing-glint')
            document.querySelector('.bot-conversation .chat-transcript').scrollLeft = 1e6
            if (glint) { const box = glint.getBoundingClientRect(); const mark = document.createElement('div'); mark.dataset.mark = ''; mark.style.cssText = 'position:fixed;pointer-events:none;border:2px solid red;z-index:99;left:' + box.left + 'px;top:' + box.top + 'px;width:' + box.width + 'px;height:' + box.height + 'px'; document.body.append(mark) }
          })()`)
          await execute('qa.frames(2)')
          writeFileSync(join(directory, `typing-${kind}-${px}.png`), (await window.webContents.capturePage()).toPNG())
          await execute("document.querySelectorAll('[data-mark]').forEach((mark) => mark.remove())")
        }
      }
    }
    await execute('qa.unmount()')
    writeFileSync(join(directory, 'evidence.json'), JSON.stringify({ typing, hidden, quickReactions, allReactions, appletNarrow, appletRoomy, hover, afterHover, keyboard, roomy, narrowed, openedSteps, openedMeasured, pageErrors: await execute('qa.errors()'), rendererErrors }))
  } finally {
    window.destroy()
    server.close()
  }
}
main().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
