// Real-build proof for #3160 (throwaway, CI only). Starts the built app (`npm run build`) under Playwright's Electron
// support with a clean home, makes a bot on a fake model (scripts/bot-ask-proof/fake-model.mjs), and sends the bot
// "Open <url> and ask me: <reason>": its run calls browser_open, then browser_request_human on that session. It reads
// the bot's list entry (`bots.personal.list`, what the phone lists) and its browser view (`bots.browser.get`), shows
// both in a box over the window, then takes control as a phone does (`bots.browser.watch` + `bots.browser.hold` take)
// and reads them again. Screenshots every step: the frames of the GIF.
//
//   PW_PREFIX=<folder with playwright-core> node <this> <artifacts dir> <label>
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync, existsSync, readdirSync, copyFileSync, openSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const { _electron: electron } = createRequire(join(resolve(process.env.PW_PREFIX), 'package.json'))('playwright-core')
const repo = resolve('.')
const here = dirname(fileURLToPath(import.meta.url))
const out = resolve(process.argv[2] || 'bot-ask-proof')
const label = process.argv[3] || 'build'
const home = join(out, 'home')
const userData = join(out, 'user-data')
const shots = join(out, 'shots')
for (const dir of [out, home, userData, shots]) mkdirSync(dir, { recursive: true })
const report = []
const note = (line) => { const text = `${new Date().toISOString()} ${line}`; console.log(text); report.push(text) }
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
let shotIndex = 0
const results = { label, steps: [] }

const model = spawn(process.execPath, [join(here, 'fake-model.mjs')], { stdio: ['ignore', 'pipe', 'pipe'] })
const modelLog = []
model.stdout.on('data', (part) => modelLog.push(String(part)))
model.stderr.on('data', (part) => modelLog.push(String(part)))

const env = { ...process.env, MOUSSE_HOME: home, MOUSSE_ELECTRON_USER_DATA: userData, MOUSSE_BROWSER_ROOT: join(home, 'browser'), MOUSSE_ARTIFACT_ROOT: join(home, 'artifacts') }
delete env.ELECTRON_RUN_AS_NODE
const electronPath = createRequire(join(repo, 'package.json'))('electron')
const mainLog = []
const saveAll = () => {
  writeFileSync(join(out, 'results.json'), JSON.stringify(results, null, 2))
  writeFileSync(join(out, 'report.txt'), report.join('\n'))
  writeFileSync(join(out, 'main.log'), mainLog.join(''))
  writeFileSync(join(out, 'fake-model.log'), modelLog.join(''))
  for (const name of ['mms-startup.log']) if (existsSync(join(home, name))) copyFileSync(join(home, name), join(out, `home-${name}`))
  const logs = join(home, 'logs')
  if (existsSync(logs)) for (const name of readdirSync(logs)) copyFileSync(join(logs, name), join(out, `home-logs-${name}`))
}
setTimeout(() => { note('WATCHDOG: 20 minutes, stopping'); saveAll(); process.exit(3) }, 20 * 60_000).unref()

// The service starts first, as `scripts/bot-e2e.mjs` starts it: a window started under Playwright spawns one that never
// becomes ready on the runner (it inherits the inspector), so the window finds this one running and connects to it.
const daemonEnv = { ...env }
delete daemonEnv.MOUSSE_CLI
const daemonLog = openSync(join(out, 'daemon.log'), 'a')
const daemon = spawn(electronPath, [join(repo, 'out', 'cli', 'index.js'), 'service', 'run'], { cwd: repo, env: daemonEnv, stdio: ['ignore', daemonLog, daemonLog], windowsHide: true })
daemon.on('exit', (code) => note(`service exited ${code}`))
const serviceUp = await waitFor(async () => existsSync(join(home, 'mms.owner.json')), 300_000, 1000)
note(`service owner record: ${Boolean(serviceUp)}`)
if (!serviceUp) { saveAll(); daemon.kill(); model.kill(); process.exit(1) }

const app = await electron.launch({ executablePath: electronPath, args: ['.', `--user-data-dir=${userData}`], cwd: repo, env, timeout: 180_000 })
app.process().stdout?.on('data', (part) => mainLog.push(String(part)))
app.process().stderr?.on('data', (part) => mainLog.push(String(part)))
let page
for (const until = Date.now() + 180_000; !page && Date.now() < until;) {
  page = app.windows().find((candidate) => /renderer[\\/]index\.html/.test(candidate.url()))
  if (!page) await sleep(500)
}
if (!page) { note('no main window in 180 s'); saveAll(); await app.close().catch(() => undefined); process.exit(1) }
page.on('console', (message) => mainLog.push(`[renderer ${message.type()}] ${message.text()}\n`))
await app.evaluate(({ BrowserWindow }) => {
  const win = BrowserWindow.getAllWindows().find((candidate) => /renderer[\\/]index\.html/.test(candidate.webContents.getURL()))
  win?.setSize(1440, 900); win?.center(); win?.show(); win?.focus()
}).catch(() => undefined)
await page.waitForLoadState('domcontentloaded', { timeout: 60_000 }).catch((error) => note(`load state: ${error.message}`))
note('window open')

async function shot(name) {
  await page.screenshot({ path: join(shots, `${String(++shotIndex).padStart(3, '0')}-${name}.png`) }).catch((error) => note(`screenshot ${name} failed: ${error.message}`))
}
async function waitFor(check, ms, every = 500) {
  for (const until = Date.now() + ms; ;) {
    const value = await check().catch(() => undefined)
    if (value) return value
    if (Date.now() > until) return undefined
    await sleep(every)
  }
}

// --- service connection (scripts/xdev-e2e/proof-driver.ts, bundled to out/proof-driver.mjs) ---------------------
await waitFor(async () => existsSync(join(home, 'mms.owner.json')), 180_000)
note(`service owner record: ${existsSync(join(home, 'mms.owner.json'))}`)
const driver = spawn(process.execPath, [join(repo, 'out/proof-driver.mjs'), 'session'], { env, stdio: ['pipe', 'pipe', 'pipe'] })
const pending = new Map()
let nextId = 0
const driverErr = []
driver.stderr.on('data', (part) => driverErr.push(String(part)))
createInterface({ input: driver.stdout }).on('line', (line) => {
  let value
  try { value = JSON.parse(line) } catch { return }
  if (value.id !== undefined && pending.has(value.id)) { pending.get(value.id)(value); pending.delete(value.id) }
})
const call = (method, params, timeoutMs = 60_000) => new Promise((done) => {
  const id = ++nextId
  pending.set(id, done)
  setTimeout(() => { if (pending.delete(id)) done({ ok: false, code: 'no_answer', message: `${method}: no answer` }) }, timeoutMs + 5000)
  driver.stdin.write(`${JSON.stringify({ id, method, params, timeoutMs })}\n`)
})
const must = async (method, params, timeoutMs) => {
  const answer = await call(method, params, timeoutMs)
  if (!answer.ok) throw new Error(`${method}: ${answer.code} ${answer.message}`)
  return answer.result
}

let bot
/** What the service says now: the bot's list entry's `browser` and its browser view's `asks`, shown over the window. */
async function probe(step) {
  const list = await call('bots.personal.list', {})
  const entry = list.ok ? list.result.bots.find((candidate) => candidate.id === bot.id) : undefined
  const view = await call('bots.browser.get', { botId: bot.id })
  const seen = {
    step,
    listBrowser: list.ok ? (entry?.browser ?? null) : `error ${list.code}`,
    viewAsks: view.ok ? (view.result.browser.asks ?? null) : `error ${view.code}`,
    viewControl: view.ok ? view.result.browser.control : undefined,
    viewOpen: view.ok ? view.result.browser.open : undefined
  }
  results.steps.push(seen)
  note(`probe ${step}: ${JSON.stringify(seen)}`)
  await page.evaluate(({ seen, label }) => {
    let box = document.getElementById('proof-probe')
    if (!box) {
      box = document.createElement('pre')
      box.id = 'proof-probe'
      box.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483647;max-width:560px;white-space:pre-wrap;margin:0;padding:10px 12px;font:12px/1.45 Consolas,monospace;background:#111c;color:#e8f5e9;border:2px solid #4caf50;border-radius:8px;pointer-events:none'
      document.body.appendChild(box)
    }
    box.textContent = `[${label}] service answers, read by the proof script\nstep: ${seen.step}\nbots.personal.list → browser: ${JSON.stringify(seen.listBrowser)}\nbots.browser.get → asks: ${JSON.stringify(seen.viewAsks)}  control: ${seen.viewControl}`
  }, { seen, label }).catch((error) => note(`overlay: ${error.message}`))
  return seen
}

let failed = false
const REASON = 'Type the 6-digit code from your phone'
try {
  await sleep(3000)
  const skip = page.getByRole('button', { name: /^Skip/ }).first()
  if (await skip.isVisible({ timeout: 15_000 }).catch(() => false)) { await skip.click(); note('skipped first-run setup') }
  await sleep(1000)
  const connected = await must('providers.local.connect', { address: 'http://127.0.0.1:11434', allowCleartext: true }, 60_000)
  note(`local models: ${JSON.stringify(connected).slice(0, 200)}`)
  await call('providers.instances.add', { driver: 'pi', config: { provider: 'local-ollama' } })
  const tools = await call('providers.local.checkTools', { providerId: 'local-ollama', modelId: 'xdev-echo:latest' }, 90_000)
  note(`tool check: ${JSON.stringify(tools).slice(0, 200)}`)
  const pick = { instanceId: 'pi:local-ollama', model: 'xdev-echo:latest' }
  bot = (await must('bots.create', { look: { colour: 'blue', accessory: 'none' }, name: 'Askbot', description: 'Asks you to step in on its page.', clientRequestId: randomUUID(), slots: { talk: pick, light: pick, medium: pick, hard: pick } }, 90_000)).bot
  note(`bot ${bot.id} home ${bot.homeThreadId}`)
  await sleep(2000)
  // The bot's chat, as the owner opens it: the sidebar's Chats, then its row.
  const chatsTab = page.getByText('Chats', { exact: true }).first()
  if (await chatsTab.isVisible({ timeout: 10_000 }).catch(() => false)) { await chatsTab.click(); note('opened Chats'); await sleep(1500) }
  let inChat = await page.getByText('Askbot', { exact: true }).first().click({ timeout: 30_000 }).then(() => true, (error) => { note(`no Askbot row: ${error.message.split('\n')[0]}`); return false })
  await sleep(2000)
  await probe('1. before: no tab')
  await shot('before')

  const chat = async () => (await must('bots.chat.list', { botId: bot.id }, 60_000)).messages ?? []
  const before = (await chat()).length
  const text = `Open https://example.com/ and ask me: ${REASON}`
  const box = page.getByRole('textbox').last()
  if (inChat) inChat = await (async () => { await box.click({ timeout: 10_000 }); await box.fill(text); await shot('typed'); await page.keyboard.press('Enter'); return true })().catch((error) => { note(`typing failed: ${error.message.split('\n')[0]}`); return false })
  await sleep(3000)
  if (!inChat || (await chat()).length === before) {
    await must('bots.chat.send', { botId: bot.id, text, clientRequestId: randomUUID() })
    note('sent through the service (bots.chat.send): the composer path did not')
  }
  note(`asked: ${text}`)
  // The bot asks to use the browser: the owner clicks Allow, as they would.
  let allowed = 0
  const reply = await waitFor(async () => {
    // Done once the bot's work said it needs the owner on the page (it reports to the chat), or the list shows the ask.
    const found = (await chat()).slice(before).find((message) => /I need you on the page|gave no session id|no tool /.test(JSON.stringify(message)))
    if (found) return found
    const list = await call('bots.personal.list', {})
    const entry = list.ok ? list.result.bots.find((candidate) => candidate.id === bot.id) : undefined
    if (entry?.browser?.asks) return { listed: entry.browser }
    const allow = page.getByRole('button', { name: 'Allow', exact: true }).last()
    if (allowed < 4 && await allow.isVisible().catch(() => false)) {
      await shot(`allow-${allowed}`)
      await allow.click().catch((error) => note(`Allow click: ${error.message.split('\n')[0]}`))
      allowed += 1
      note('clicked Allow')
      await sleep(1500)
      await shot(`allowed-${allowed}`)
    }
    return undefined
  }, 240_000, 1000)
  note(`reply: ${reply ? JSON.stringify(reply).slice(0, 1200) : '(none in 240 s)'}`)
  results.reply = reply ? JSON.stringify(reply).slice(0, 2000) : null
  await sleep(1500)
  // The list update is coalesced (250 ms): read it until it settles, up to 20 s.
  await waitFor(async () => (await probe('2. after the bot asked')).listBrowser?.asks, 20_000, 1000)
  await shot('asked')
  // The bot's tab in the window: the side panel shows it when its preview is expanded.
  const expand = page.getByRole('button', { name: /^Expand |^Show browser preview/ }).first()
  if (await expand.isVisible().catch(() => false)) { await expand.click().catch(() => undefined); note('expanded the bot\'s browser'); await sleep(2000) }
  await probe('2. after the bot asked')
  await shot('asked-2')
  results.chat = (await chat()).slice(before).map((message) => `${message.author}: ${String(message.text ?? message.kind).slice(0, 300)}`)
  note(`chat: ${JSON.stringify(results.chat)}`)

  // Take control as a phone does: a view watches the bot's browser and takes hold of it.
  const viewId = `proof-${randomUUID()}`
  const watched = await call('bots.browser.watch', { botId: bot.id, watchId: randomUUID(), width: 640, fps: 1, viewId })
  note(`watch: ${watched.ok ? 'ok' : `${watched.code} ${watched.message}`}`)
  const held = await call('bots.browser.hold', { botId: bot.id, viewId, request: { op: 'take', platform: 'other' } })
  note(`hold take: ${held.ok ? JSON.stringify(held.result).slice(0, 400) : `${held.code} ${held.message}`}`)
  results.hold = held.ok ? 'ok' : `${held.code} ${held.message}`
  await sleep(1000)
  await waitFor(async () => { const seen = await probe('3. after Take control'); return seen.listBrowser && !seen.listBrowser.asks }, 15_000, 1000)
  await shot('taken')
  await sleep(1500)
  await shot('taken-2')
} catch (error) {
  failed = true
  note(`FAILED: ${error.stack || error}`)
  await shot('failed')
} finally {
  saveAll()
  writeFileSync(join(out, 'driver.err.log'), driverErr.join(''))
  driver.stdin.end()
  await Promise.race([app.close().catch(() => undefined), sleep(15_000)])
  try { app.process().kill() } catch {}
  model.kill()
  driver.kill()
  daemon.kill()
  saveAll()
}
process.exit(failed ? 1 : 0)
