// Throwaway Electron 44 check (never merged): unpack one packaged Mousse from its release artifact, load its native
// modules and open a terminal inside its own Electron, then start the app and check that its window loads.
// Usage: node package-smoke.mjs <artifact dir> <work dir>
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [artifacts, work] = process.argv.slice(2).map((p) => resolve(p))
mkdirSync(work, { recursive: true })
const here = fileURLToPath(new URL('.', import.meta.url))
const report = { platform: process.platform, arch: process.arch }
const find = (pattern) => readdirSync(artifacts).find((name) => pattern.test(name))
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 300000, ...options })
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited ${result.status}: ${result.stderr || result.stdout}`)
  return result.stdout
}

let exe, resources
if (process.platform === 'linux') {
  const image = join(artifacts, find(/^Mousse-.*\.AppImage$/))
  chmodSync(image, 0o755)
  run(image, ['--appimage-extract'], { cwd: work })
  exe = join(work, 'squashfs-root', 'mousse')
  resources = join(work, 'squashfs-root', 'resources')
} else if (process.platform === 'win32') {
  const installer = join(artifacts, find(/^Mousse\.Setup\..*\.exe$/))
  const dir = join(work, 'installed')
  run(installer, ['/S', `/D=${dir}`])
  exe = join(dir, 'Mousse.exe')
  resources = join(dir, 'resources')
} else {
  const zip = join(artifacts, find(/^Mousse-.*-mac\.zip$/))
  run('ditto', ['-x', '-k', zip, work])
  const app = join(work, 'Mousse.app')
  exe = join(app, 'Contents', 'MacOS', 'Mousse')
  resources = join(app, 'Contents', 'Resources')
  report.minimumSystemVersion = run('plutil', ['-extract', 'LSMinimumSystemVersion', 'raw', join(app, 'Contents', 'Info.plist')]).trim()
}
if (!existsSync(exe)) throw new Error(`No packaged executable at ${exe}`)

// 1. Native modules and a terminal, inside the packaged Electron.
const native = spawnSync(exe, [join(here, 'native-smoke.cjs'), resources], { encoding: 'utf8', timeout: 120000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
report.native = { status: native.status, signal: native.signal, stdout: native.stdout.slice(-4000), stderr: native.stderr.slice(-2000) }
try { report.native.result = JSON.parse(native.stdout) } catch {}

// 2. The app itself starts and its window loads.
const home = join(work, 'home')
mkdirSync(home, { recursive: true })
const port = 9339
// On Linux the app starts itself again with --ozone-platform=x11 unless it has it (src/main/linuxRendering.ts).
const args = [`--remote-debugging-port=${port}`, ...(process.platform === 'linux' ? ['--no-sandbox', '--ozone-platform=x11'] : [])]
const child = spawn(exe, args, { env: { ...process.env, MOUSSE_HOME: home, ELECTRON_ENABLE_LOGGING: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
let output = ''
child.stdout.on('data', (b) => { output = (output + b).slice(-8000) })
child.stderr.on('data', (b) => { output = (output + b).slice(-8000) })
let exited = null
child.on('exit', (code, signal) => { exited = { code, signal } })
const delay = (ms) => new Promise((done) => setTimeout(done, ms))
let pages = []
for (let i = 0; i < 90 && !exited; i++) {
  await delay(1000)
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    pages = list.filter((page) => page.type === 'page').map((page) => ({ title: page.title, url: page.url.slice(0, 120) }))
    if (pages.some((page) => page.url.includes('index.html') || page.url.startsWith('file:') || page.url.startsWith('app:'))) break
  } catch {}
}
if (pages.length && !exited) {
  // The window's own renderer answers, and the page drew something.
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const target = list.find((page) => page.type === 'page')
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((done, fail) => { ws.onopen = done; ws.onerror = fail })
    const answer = new Promise((done) => { ws.onmessage = (event) => done(JSON.parse(event.data)) })
    await delay(8000)
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'JSON.stringify({ ready: document.readyState, elements: document.querySelectorAll("*").length, text: document.body.innerText.slice(0, 200), electron: navigator.userAgent.match(/Electron\\/[\\d.]+/)?.[0], chrome: navigator.userAgent.match(/Chrome\\/[\\d.]+/)?.[0] })', returnByValue: true } }))
    const reply = await Promise.race([answer, delay(15000).then(() => null)])
    report.window = reply?.result?.result?.value ? JSON.parse(reply.result.result.value) : { noAnswer: true }
    ws.close()
  } catch (error) {
    report.window = { error: String(error) }
  }
}
await delay(2000)
report.gui = { pages, exitedEarly: exited, aliveAfterChecks: !exited }
if (!exited) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
  else child.kill('SIGKILL')
}
report.gui.output = output.slice(-3000)
writeFileSync(join(work, 'report.json'), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))

const nativeOk = report.native.status === 0
const guiOk = pages.length > 0 && !exited && report.window && !report.window.error && !report.window.noAnswer && report.window.elements > 20
console.log(`native modules and terminal: ${nativeOk ? 'ok' : 'FAILED'}; app window: ${guiOk ? 'ok' : 'FAILED'}`)
if (process.platform === 'darwin' && report.minimumSystemVersion !== '13.0') { console.log('LSMinimumSystemVersion is not 13.0'); process.exit(1) }
process.exit(nativeOk && guiOk ? 0 : 1)
