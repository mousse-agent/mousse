// Pictures of Group controls from the layout preview (tests/fixtures/groups/preview.mjs), for a person to look at. They
// show the real components over made-up people and services: they prove how it looks, never that a service works.
//   node scripts/groups-bench/preview-shots.mjs --out <folder>
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import electron from 'electron'

/**
 * One picture each. `shows`: words that must be there first, and are scrolled to. `press`: the label of a control that is
 * pressed before the picture, after which `gone` must be there no more.
 */
const SHOTS = [
  { name: 'channel-reads-dark', query: 'view=bots&reads=1&theme=dark', shows: 'Reads across channels' },
  { name: 'channel-reads-light', query: 'view=bots&reads=1&theme=light', shows: 'Reads across channels' },
  { name: 'channel-reads-stopped', query: 'view=bots&reads=1&theme=dark', shows: 'Reads across channels', press: 'Stop Release helper reading #design', gone: 'Reads #design' },
  { name: 'group-setup-dark', query: 'view=setup&theme=dark', shows: 'Atlas wants to set up Launch team' },
  { name: 'group-setup-light', query: 'view=setup&theme=light', shows: 'Atlas wants to set up Launch team' },
  { name: 'group-setup-stopped', query: 'view=setup&state=stopped&theme=dark', shows: 'Launch team isn’t finished' },
  { name: 'group-setup-waits', query: 'view=setup&state=waits&theme=dark', shows: 'Launch team isn’t finished yet' },
  { name: 'creator-dark', query: 'view=settings&part=bots&creator=1&theme=dark', shows: 'Bot that made this Group' },
  { name: 'creator-light', query: 'view=settings&part=bots&creator=1&theme=light', shows: 'Bot that made this Group' },
  { name: 'bot-tools-dark', query: 'view=permissions&as=sam&tools=on&theme=dark', shows: 'search_mail' },
  { name: 'bot-tools-light', query: 'view=permissions&as=sam&tools=on&theme=light', shows: 'search_mail' },
  { name: 'bot-tools-line', query: 'view=permissions&as=sam&tools=on&page=settings&theme=dark', shows: 'Tools' },
  { name: 'bot-tools-empty', query: 'view=permissions&as=sam&tools=empty&theme=dark', shows: 'None yet.' },
  { name: 'bot-tools-changed', query: 'view=permissions&as=sam&tools=changed&theme=dark', shows: 'Changed, add it again' },
  { name: 'bot-tools-other-readers', query: 'view=permissions&as=sam&tools=readers&theme=dark', shows: 'Other people read this channel now' },
  { name: 'bot-tools-removed', query: 'view=permissions&as=sam&tools=on&theme=dark', shows: 'search_mail', press: 'Remove search_mail of Mail', gone: 'search_mail' }
]

const at = process.argv.indexOf('--out')
if (at < 0 || !process.argv[at + 1]) throw new Error('Say where to put the pictures: --out <folder>')
const out = resolve(process.argv[at + 1])

// Runs in Electron. It ends by itself, with a code that says whether every picture was made.
const MAIN = `
const { app, BrowserWindow } = require('electron')
const { readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { base, out, shots } = JSON.parse(readFileSync(join(__dirname, 'shots.json'), 'utf8'))
const pause = (ms) => new Promise((done) => setTimeout(done, ms))
app.whenReady().then(async () => {
  let failed = 0
  for (const { name, query, shows, press, gone } of shots) {
    const window = new BrowserWindow({ width: 1280, height: 900, webPreferences: { backgroundThrottling: false } })
    const page = window.webContents
    // What the page itself says went wrong: without it a page that never drew tells nothing.
    const said = []
    page.on('console-message', (event) => { if (event.level === 'error') said.push(String(event.message).slice(0, 600)) })
    page.on('did-fail-load', (_event, code, why, url) => said.push(why + ' (' + code + ') ' + url))
    const run = (code) => page.executeJavaScript(code)
    const until = async (code, what) => {
      for (const end = Date.now() + 30000; Date.now() < end; await pause(100)) if (await run(code)) return
      throw new Error(what)
    }
    try {
      await window.loadURL(base + query)
      const has = (words) => 'document.body.innerText.includes(' + JSON.stringify(words) + ')'
      await until(has(shows), 'it never showed "' + shows + '"')
      await run('[...document.querySelectorAll("h3")].find((h) => h.textContent.includes(' + JSON.stringify(shows) + '))?.scrollIntoView({ block: "center" })')
      if (press) {
        const pressed = await run('(() => { const b = document.querySelector("[aria-label=" + JSON.stringify(' + JSON.stringify(press) + ') + "]"); b?.click(); return !!b })()')
        if (!pressed) throw new Error('there is no "' + press + '"')
        await until('!' + has(gone), '"' + gone + '" did not go away')
      }
      await run('document.fonts.ready.then(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))')
      // As it stands, not halfway through its entrance.
      await run('document.getAnimations().forEach((one) => { try { one.finish() } catch { /* one without an end */ } })')
      page.debugger.attach()
      const { data } = await page.debugger.sendCommand('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(out, name + '.png'), Buffer.from(data, 'base64'))
      console.log('ok ' + name)
    } catch (error) {
      failed = 1
      console.log('FAILED ' + name + ': ' + error.message)
      for (const line of [...new Set(said)].slice(0, 5)) console.log('  the page: ' + line)
      console.log('  it shows: ' + String(await run('document.body.innerText.slice(0, 200)').catch((e) => e.message)))
    } finally {
      window.destroy()
    }
  }
  app.exit(failed)
})
// The last window of a picture closes before the next one opens.
app.on('window-all-closed', () => {})
`

const folder = await mkdtemp(join(tmpdir(), 'mousse-preview-'))
const server = spawn(process.execPath, ['tests/fixtures/groups/preview.mjs'], { stdio: ['ignore', 'pipe', 'inherit'] })
try {
  await mkdir(out, { recursive: true })
  const base = await new Promise((done, fail) => {
    let said = ''
    server.stdout.on('data', (data) => {
      said += data
      const url = /(http:\/\/127\.0\.0\.1:\d+\/\S+preview\.html\?)/.exec(said)
      if (url) done(url[1])
    })
    server.once('error', fail)
    server.once('exit', (code) => fail(new Error('The preview ended with ' + code)))
    setTimeout(() => fail(new Error('The preview did not start')), 60_000).unref()
  })
  await writeFile(join(folder, 'main.cjs'), MAIN)
  await writeFile(join(folder, 'shots.json'), JSON.stringify({ base, out, shots: SHOTS }))
  const app = spawn(electron, [join(folder, 'main.cjs'), '--ozone-platform=headless', '--ozone-override-screen-size=1280,900'], { stdio: 'inherit' })
  process.exitCode = await new Promise((done, fail) => app.once('error', fail).once('close', (code) => done(code ?? 1)))
  for (const { name } of SHOTS) if (!process.exitCode) await readFile(join(out, name + '.png'))
} finally {
  server.kill()
  await rm(folder, { recursive: true, force: true })
}
