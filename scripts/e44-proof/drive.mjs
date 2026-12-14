// Temporary proof driver for the Electron 44 PR. Runs a packaged Mousse on a CI runner and drives it.
//   node drive.mjs smoke   <exe> <outDir>
//   node drive.mjs flows   <exe> <outDir> <label>         (Windows: records a GIF of each flow)
//   node drive.mjs storage <exe> <outDir> <dataDir> <mark>  (writes and reads in-app browser storage)
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync, appendFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const [mode, exe, outArg, ...rest] = process.argv.slice(2)
const out = resolve(outArg)
mkdirSync(out, { recursive: true })
const here = dirname(fileURLToPath(import.meta.url))
const tools = process.env.PROOF_TOOLS || join(process.env.RUNNER_TEMP, 'tools')
const { _electron } = await import(pathToFileURL(join(tools, 'node_modules/playwright-core/index.mjs')).href)
const ffmpeg = process.platform === 'win32' ? join(tools, 'node_modules/ffmpeg-static/ffmpeg.exe') : ''
const report = { mode, exe, platform: process.platform, arch: process.arch, steps: [] }
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

function log(step, detail) {
  const line = { at: new Date().toISOString(), step, ...(detail === undefined ? {} : { detail }) }
  report.steps.push(line)
  console.log(JSON.stringify(line))
}
function saveReport() { writeFileSync(join(out, `report-${mode}${rest.length ? '-' + rest[rest.length - 1] : ''}.json`), JSON.stringify(report, null, 2)) }

function win(action, value = '', extra = {}) {
  const args = ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', join(here, 'win.ps1'), '-Action', action]
  if (value !== '') args.push('-Value', value)
  for (const [key, number] of Object.entries(extra)) args.push(`-${key}`, String(number))
  const text = execFileSync('powershell.exe', args, { encoding: 'utf8' }).trim()
  log(`win ${action}${value ? ' ' + value : ''}`, text)
  return text
}

async function until(read, accept, label, timeout = 30000) {
  const deadline = Date.now() + timeout
  let value
  while (Date.now() < deadline) {
    try { value = await read() } catch (error) { value = String(error) }
    if (accept(value)) return value
    await sleep(250)
  }
  throw new Error(`${label}: ${JSON.stringify(value)?.slice(0, 2000)}`)
}

async function launch(dataDir) {
  const userData = join(dataDir, 'user-data')
  const home = join(dataDir, 'mousse-home')
  mkdirSync(userData, { recursive: true })
  mkdirSync(home, { recursive: true })
  const env = { ...process.env, MOUSSE_HOME: home }
  delete env.ELECTRON_RUN_AS_NODE
  const args = [`--user-data-dir=${userData}`]
  if (process.platform === 'linux') args.push('--ozone-platform=x11')
  const app = await _electron.launch({ executablePath: exe, args, env, timeout: 120000 })
  const child = app.process()
  child.stdout?.on('data', (bytes) => appendFileSync(join(out, `app-${mode}.log`), bytes))
  child.stderr?.on('data', (bytes) => appendFileSync(join(out, `app-${mode}.log`), bytes))
  const versions = await app.evaluate(() => ({ electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node }))
  log('launched', versions)
  report.versions = versions
  return app
}

async function mainPage(app) {
  const page = await until(async () => app.windows().find((candidate) => candidate.url().endsWith('/renderer/index.html')), Boolean, 'main window', 90000)
  globalThis.currentPage = page
  await until(() => page.evaluate(() => Boolean(window.mousse && document.querySelector('#root')?.children.length)), Boolean, 'main window ready', 90000)
  return page
}

async function skipSetup(page) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const skip = page.getByRole('button', { name: 'Skip setup' })
    if (await skip.count()) { await skip.first().click(); log('skipped setup'); return }
    await sleep(500)
  }
  log('no setup screen')
}

async function buttons(page) {
  return page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => b.offsetParent).map((b) => (b.getAttribute('aria-label') || b.textContent || '').trim()).filter(Boolean).slice(0, 80))
}

async function openThread(page) {
  const id = await page.evaluate(async () => {
    const thread = await window.mousse.threads.create()
    await window.mousse.threads.select(thread.id)
    return thread.id
  })
  log('thread', id)
  await until(() => page.locator('textarea.composer-input').count(), (count) => count > 0, 'composer', 30000)
  return id
}

async function quit(app) {
  try { await app.evaluate(({ app: electronApp }) => { setTimeout(() => electronApp.exit(0), 50) }) } catch {}
  const child = app.process()
  for (let i = 0; i < 40 && child.exitCode === null; i++) await sleep(250)
  if (child.exitCode === null) child.kill()
  log('quit', child.exitCode)
}

async function shot(page, name) {
  try { await page.screenshot({ path: join(out, `${name}.png`) }) } catch (error) { log('screenshot failed', String(error)) }
}

// ---------- smoke: start, native modules, a terminal ----------
async function smoke() {
  const app = await launch(join(out, 'data'))
  const page = await mainPage(app)
  await skipSetup(page)
  await shot(page, 'smoke-main')
  const native = await app.evaluate(async ({ app: electronApp }) => {
    const { createRequire } = process.getBuiltinModule('module')
    const require = createRequire(join(electronApp.getAppPath(), 'package.json'))
    function join(a, b) { return a + '/' + b }
    const result = {}
    try {
      const pty = require('node-pty')
      const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'
      const args = process.platform === 'win32' ? ['/c', 'echo e44-pty-ok'] : ['-c', 'echo e44-pty-ok']
      result.pty = await new Promise((done) => {
        let text = ''
        const term = pty.spawn(shell, args, { cols: 80, rows: 24 })
        term.onData((data) => { text += data })
        term.onExit(({ exitCode }) => done({ exitCode, sawOutput: text.includes('e44-pty-ok') }))
        setTimeout(() => done({ timeout: true, text }), 15000)
      })
    } catch (error) { result.pty = { error: String(error) } }
    try {
      const sharp = require('sharp')
      const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#ff0000' } }).png().toBuffer()
      result.sharp = { pngBytes: png.length }
    } catch (error) { result.sharp = { error: String(error) } }
    return result
  })
  log('native modules in main', native)
  await openThread(page)
  // The app's own terminal path: the window asks for a shell, the service starts it with node-pty.
  const terminal = await page.evaluate(async () => {
    let text = ''
    const created = await window.mousse.pty.create({ agentId: 'e44-smoke-terminal', threadId: null })
    const stop = window.mousse.pty.onData(({ ptyId, data }) => { if (ptyId === created.ptyId) text += data })
    await new Promise((done) => setTimeout(done, 3000))
    await window.mousse.pty.write(created.ptyId, 'echo e44-terminal-ok\r', undefined)
    const deadline = Date.now() + 20000
    while (Date.now() < deadline && !(text.match(/e44-terminal-ok/g)?.length >= 2)) await new Promise((done) => setTimeout(done, 200))
    stop()
    await window.mousse.pty.kill(created.ptyId).catch(() => {})
    return { ptyId: created.ptyId, echoed: (text.match(/e44-terminal-ok/g)?.length ?? 0) >= 2, tail: text.slice(-400) }
  })
  log('terminal', terminal)
  await shot(page, 'smoke-thread')
  report.ok = !native.pty?.error && native.pty?.sawOutput === true && !native.sharp?.error && terminal.echoed
  await quit(app)
  if (!report.ok) throw new Error('smoke failed')
}

// ---------- storage: the in-app browser's cookies and local storage across Electron versions ----------
async function storage(dataDir, mark) {
  const app = await launch(dataDir)
  const page = await mainPage(app)
  await skipSetup(page)
  const result = await app.evaluate(async ({ app: electronApp, session, BrowserWindow }, mark) => {
    const fs = process.getBuiltinModule('fs')
    const path = process.getBuiltinModule('path')
    const partitionsDir = path.join(electronApp.getPath('userData'), 'Partitions')
    const names = new Set(['mousse-browser', 'mousse-profile-e44check'])
    if (fs.existsSync(partitionsDir)) for (const name of fs.readdirSync(partitionsDir)) if (name.startsWith('mousse-')) names.add(name)
    const out = {}
    for (const name of names) {
      const ses = session.fromPartition(`persist:${name}`)
      const before = (await ses.cookies.get({ url: 'https://example.com' })).map((c) => `${c.name}=${c.value}`)
      const win = new BrowserWindow({ show: false, webPreferences: { partition: `persist:${name}` } })
      let local = []
      try {
        await win.loadURL('https://example.com/')
        local = await win.webContents.executeJavaScript('Object.keys(localStorage).sort()')
        await win.webContents.executeJavaScript(`localStorage.setItem(${JSON.stringify('e44_' + mark)}, '1')`)
      } catch (error) { local = [`error: ${error}`] }
      win.destroy()
      await ses.cookies.set({ url: 'https://example.com', name: `e44_${mark}`, value: mark, expirationDate: Math.floor(Date.now() / 1000) + 30 * 86400, secure: true })
      await ses.cookies.flushStore()
      ses.flushStorageData()
      out[name] = { cookiesBefore: before, localStorageBefore: local }
    }
    return out
  }, mark)
  log('storage', result)
  report.storage = result
  await sleep(1500)
  await quit(app)
}

// ---------- flows: the clipboard flows the owner tests by hand, recorded ----------
let recorder
function startRecording(name) {
  const file = join(out, `${name}.mp4`)
  recorder = spawn(ffmpeg, ['-y', '-f', 'gdigrab', '-framerate', '8', '-draw_mouse', '1', '-i', 'desktop', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', file], { stdio: ['pipe', 'ignore', 'pipe'] })
  recorder.stderr.on('data', (bytes) => appendFileSync(join(out, 'ffmpeg.log'), bytes))
  recorder.file = file
  recorder.name = name
}
async function stopRecording() {
  if (!recorder) return
  const current = recorder
  recorder = undefined
  current.stdin.write('q')
  await new Promise((done) => { current.once('exit', done); setTimeout(done, 10000) })
  const gif = join(out, `${current.name}.gif`)
  execFileSync(ffmpeg, ['-y', '-i', current.file, '-vf', 'fps=6,scale=1024:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer', gif])
  log('gif', gif)
}

async function flows(label) {
  const notes = []
  const app = await launch(join(out, 'data'))
  const page = await mainPage(app)
  await skipSetup(page)
  await openThread(page)
  const [screenWidth, screenHeight] = win('screen').split('x').map(Number)
  const split = Math.round(screenHeight * 0.64)
  // Mousse on top, Notepad below it: both show in the recording.
  const placed = await app.evaluate(({ BrowserWindow }, size) => {
    const main = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/renderer/index.html'))
    main.unmaximize()
    main.setBounds({ x: 0, y: 0, width: size.width, height: size.height })
    return main.getBounds()
  }, { width: screenWidth, height: split })
  log('main window', placed)
  const notepadTop = placed.y + placed.height
  const notepad = spawn('notepad.exe', [], { stdio: 'ignore' })
  await sleep(2000)
  win('place', '*Notepad*', { X: 0, Y: notepadTop, W: screenWidth, H: screenHeight - notepadTop - 48 })
  const notepadPoint = { X: Math.round(screenWidth / 2), Y: Math.round(notepadTop + (screenHeight - notepadTop - 48) / 2) }
  const contentBounds = async () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/renderer/index.html')).getContentBounds())
  async function realPoint(locator) {
    const box = await locator.boundingBox()
    const bounds = await contentBounds()
    return { X: Math.round(bounds.x + box.x + box.width / 2), Y: Math.round(bounds.y + box.y + box.height / 2) }
  }
  async function clickNotepad() { win('click', '', notepadPoint) }
  async function clickComposer() { win('click', '', await realPoint(page.locator('textarea.composer-input').first())); await sleep(300) }
  // Each attached picture: its name as shown, and the type and size of the bytes the composer holds.
  async function attachments() {
    return page.evaluate(async () => {
      const row = document.querySelector('.composer-attachments-scroll')
      if (!row) return []
      const found = []
      for (const tile of row.children) {
        const img = tile.querySelector('img')
        const entry = { label: tile.getAttribute('aria-label') ?? '', title: tile.getAttribute('title') ?? img?.closest('[title]')?.getAttribute('title') ?? '', alt: img?.alt ?? '', text: tile.textContent?.trim().slice(0, 80) ?? '' }
        if (img?.src) {
          try { const blob = await (await fetch(img.src)).blob(); entry.type = blob.type; entry.bytes = blob.size } catch (error) { entry.fetch = String(error) }
        }
        found.push(entry)
      }
      return found
    })
  }

  // 1. Dictation paste: the text goes into the app in front, then the clipboard is put back.
  const original = 'My own copied text, kept by Mousse'
  startRecording(`${label}-1-dictation-paste`)
  await sleep(800)
  await clickNotepad()
  win('keys', `Dictation into Notepad, ${label} build:{ENTER}`)
  win('clip-text', original)
  await page.evaluate(() => window.mousse.settings.set({ pill: { enabled: true } }))
  const pill = await until(async () => app.windows().find((candidate) => candidate.url().endsWith('/renderer/pill.html')), Boolean, 'pill window', 30000)
  await until(() => pill.evaluate(() => Boolean(window.mousse?.pill?.deliverText)), Boolean, 'pill ready')
  await clickNotepad()
  await sleep(500)
  const delivered = await pill.evaluate((text) => window.mousse.pill.deliverText(text), `Hello from dictation on Electron ${label === 'before' ? '43' : '44'}.`)
  log('deliverText', delivered)
  await sleep(1200)
  win('keys', '{ENTER}Clipboard after dictation, pasted with Ctrl V:{ENTER}')
  win('keys', '^v')
  const after = win('clip-get-text')
  notes.push({ flow: 'dictation', delivered, clipboardAfter: after, restored: after === original })
  await sleep(3000)
  await stopRecording()

  // 2. A copied photo pastes as its own file (Explorer's Copy), and a photo app's Copy pastes its JPEG bytes.
  const photo = join(out, 'IMG 2041.jpg')
  win('make-jpeg', photo)
  win('keys', '^a{DEL}')
  startRecording(`${label}-2-paste-photo`)
  await sleep(800)
  win('clip-file', photo)
  log('formats after file copy', win('clip-formats'))
  await clickComposer()
  win('keys', '^v')
  await sleep(2500)
  const fromFile = await attachments()
  log('attachments after file paste', fromFile)
  win('clip-jpeg', photo)
  log('formats after photo copy', win('clip-formats'))
  await clickComposer()
  win('keys', '^v')
  await sleep(2500)
  const fromJpeg = await attachments()
  log('attachments after photo paste', fromJpeg)
  await shot(page, `${label}-2-paste-photo`)
  notes.push({ flow: 'paste photo', fromFile, fromJpeg })
  await sleep(3000)
  await stopRecording()

  // 3. Right-click Copy (selected text) and Copy link.
  await page.evaluate(() => {
    const panel = document.createElement('div')
    panel.id = 'e44-proof-targets'
    panel.style.cssText = 'position:fixed;right:24px;top:90px;z-index:99999;padding:12px 16px;background:#fff;color:#111;border:2px solid #4a6cf7;border-radius:8px;font:14px sans-serif;display:flex;gap:16px;align-items:center'
    const canvas = document.createElement('canvas')
    canvas.width = 120; canvas.height = 80
    const g = canvas.getContext('2d')
    const grad = g.createLinearGradient(0, 0, 120, 80)
    grad.addColorStop(0, '#ff7a18'); grad.addColorStop(1, '#2b5876')
    g.fillStyle = grad; g.fillRect(0, 0, 120, 80)
    g.fillStyle = '#fff'; g.font = 'bold 16px sans-serif'; g.fillText('E44 proof', 18, 46)
    const img = document.createElement('img')
    img.id = 'e44-proof-image'
    img.src = canvas.toDataURL('image/png')
    img.width = 120; img.height = 80
    const link = document.createElement('a')
    link.id = 'e44-proof-link'
    link.href = 'https://example.com/electron-44-proof'
    link.textContent = 'A link to copy'
    panel.append(img, link)
    document.body.append(panel)
  })
  const composer = page.locator('textarea.composer-input').first()
  startRecording(`${label}-3-right-click-copy-and-copy-link`)
  await sleep(800)
  await clickComposer()
  win('keys', '^a{DEL}')
  win('keys', 'Text copied with right-click Copy')
  win('keys', '^a')
  await sleep(400)
  win('right-click', '', await realPoint(composer))
  win('menu-pick', 'Copy', { X: 2 })
  await sleep(500)
  const copiedText = win('clip-get-text')
  await clickNotepad()
  win('keys', '^a{DEL}Right-click Copy gave:{ENTER}')
  win('keys', '^v')
  win('right-click', '', await realPoint(page.locator('#e44-proof-link')))
  win('menu-pick', 'Copy link', { X: 1 })
  await sleep(500)
  const copiedLink = win('clip-get-text')
  await clickNotepad()
  win('keys', '{ENTER}Copy link gave:{ENTER}')
  win('keys', '^v')
  notes.push({ flow: 'right-click copy', copiedText, ok: copiedText === 'Text copied with right-click Copy' })
  notes.push({ flow: 'copy link', copiedLink, ok: copiedLink === 'https://example.com/electron-44-proof' })
  await sleep(3000)
  await stopRecording()

  // 4. Copy picture: right-click Copy image, and the app's own Copy image (PNG bytes from the window), each pasted back.
  startRecording(`${label}-4-copy-picture`)
  await sleep(800)
  await clickComposer()
  win('keys', '^a{DEL}')
  win('right-click', '', await realPoint(page.locator('#e44-proof-image')))
  win('menu-pick', 'Copy image', { X: 1 })
  await sleep(700)
  const menuImage = win('clip-has-image')
  log('formats after Copy image', win('clip-formats'))
  await clickComposer()
  win('keys', '^v')
  await sleep(2500)
  const afterMenuImage = await attachments()
  const written = await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 160; canvas.height = 100
    const g = canvas.getContext('2d')
    g.fillStyle = '#1b998b'; g.fillRect(0, 0, 160, 100)
    g.fillStyle = '#fff'; g.font = 'bold 18px sans-serif'; g.fillText('Copy picture', 20, 56)
    const blob = await new Promise((done) => canvas.toBlob(done, 'image/png'))
    const bytes = new Uint8Array(await blob.arrayBuffer())
    try { await window.mousse.clipboard.writeImage(bytes); return 'written' } catch (error) { return String(error) }
  })
  log('clipboard.writeImage', written)
  const writtenImage = win('clip-has-image')
  log('formats after writeImage', win('clip-formats'))
  await clickComposer()
  win('keys', '^v')
  await sleep(2500)
  const afterWritten = await attachments()
  await shot(page, `${label}-4-copy-picture`)
  notes.push({ flow: 'copy picture', menuImage, afterMenuImage, written, writtenImage, afterWritten })
  await sleep(3000)
  await stopRecording()

  report.notes = notes
  await quit(app)
  try { notepad.kill() } catch {}
}

try {
  if (mode === 'smoke') await smoke()
  else if (mode === 'storage') await storage(resolve(rest[0]), rest[1])
  else if (mode === 'flows') await flows(rest[0])
  else throw new Error(`unknown mode ${mode}`)
  report.done = true
} catch (error) {
  report.error = String(error?.stack ?? error)
  console.error(report.error)
  if (globalThis.currentPage) {
    await shot(globalThis.currentPage, 'error')
    try { report.buttons = await buttons(globalThis.currentPage) } catch {}
  }
  process.exitCode = 1
} finally {
  if (recorder) await stopRecording().catch(() => {})
  saveReport()
  if (!existsSync(join(out, 'keep'))) writeFileSync(join(out, 'keep'), '')
  void readdirSync
  setTimeout(() => process.exit(process.exitCode ?? 0), 500)
}
