// A private Spaces server that nobody configured, from two freshly installed desktop apps: Mina sets it up with the link
// and code the server wrote on its first start, and Jo joins with her invite link. Neither app has a Groups profile or a
// file placed by hand, and neither trusts the server before its person does.
//
//   node scripts/groups-bench/trust-check.mjs --server <mousse-spaces> --out <folder>
//
// The server listens on this computer's own network address, as a link never names a loopback one. Linux, no display and
// nobody at the computer: the system's question is SIMULATED (consent.mjs). All people and words are made up.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Desktop } from './desktop.mjs'
import { Failed, until } from './lib.mjs'
import { Server } from './server.mjs'

const { values: option } = parseArgs({ options: { server: { type: 'string' }, out: { type: 'string' } } })
if (!option.server || !option.out) throw new Error('--server and --out are needed')
const out = resolve(option.out)
mkdirSync(out, { recursive: true })
const folder = mkdtempSync(join(tmpdir(), 'groups-trust-'))
let said = ''
const log = (who) => (text) => (said += String(text).replace(/^(?=.)/gm, `[${who}] `))
const must = (ok, why) => {
  if (!ok) throw new Failed(why)
}

const ip = Object.values(networkInterfaces()).flat().find((one) => one.family === 'IPv4' && !one.internal && !one.address.startsWith('169.254.'))?.address

/** As its owner starts it for the first time: nobody may make Groups before the setup link and code are used. */
class OwnServer extends Server {
  constructor(name, port) {
    super({ binary: resolve(option.server), folder: join(folder, name), log: log(name) })
    this.ip = ip
    this.port = port
  }
  async command() {
    return ['serve-public', this.data, this.address, ip, ...this.files(), '@' + this.file('creator')]
  }
  /** What it wrote for its owner alone: a link, and the code to type with it. */
  async setup() {
    const file = this.file('creator.code')
    await until('the server wrote its setup link', 20_000, () => existsSync(file) || undefined)
    const [link, code] = readFileSync(file, 'utf8').trim().split('\n')
    return { link, code }
  }
}

const results = []
let shown
async function check(name, act) {
  const start = Date.now()
  try {
    const more = await act()
    results.push({ name, passed: true, ms: Date.now() - start })
    console.log(`passed  ${name}${more ? '  ' + more : ''}`)
  } catch (error) {
    results.push({ name, passed: false, why: error.message, ms: Date.now() - start })
    console.log(`FAILED  ${name}\n        ${error.message}\n        on screen: ${await dialog(shown).catch(() => '?')}`)
    await shown?.picture(join(out, 'trust-failed.png')).catch(() => {})
    throw error
  }
}
const dialog = (app) => app.js(`document.querySelector('[role=dialog]')?.innerText.replace(/\\n+/g, ' / ') ?? ''`)
const says = (app, words, ms = 25_000) =>
  until(`the dialog says "${words}"`, ms, async () => ((await dialog(app)).includes(words) ? true : undefined))
const picture = (app, name) => app.picture(join(out, name + '.png'))

async function fresh(name) {
  const app = new Desktop({ home: join(folder, name), log: log(name) })
  const groups = await app.makeProfile()
  must(!existsSync(join(groups, 'profile.json')), `${name} has a Groups profile before anything was asked`)
  shown = app
  await app.start()
  await app.enter()
  const { capabilities } = await until(`${name}'s Groups client answers`, 30_000, () => app.request('groups.capabilities').catch(() => undefined))
  must(['groups.server.review', 'groups.server.trust'].every((one) => capabilities.includes(one)), 'this Groups client cannot review and trust a server')
  return app
}
async function setUp(app, { link, code }) {
  await app.fill('Setup link', link)
  await app.fill('Setup code', code)
  await app.click('Review server')
}

const server = new OwnServer('server')
const other = new OwnServer('other')
let mina, jo, invite
try {
  must(ip, 'this computer has no network address of its own')
  await server.prepare('IP:' + ip)
  await server.start()
  const setup = await server.setup()

  await check('a fresh app shows what the setup link names, and has asked nobody yet', async () => {
    mina = await fresh('mina')
    await mina.click('Create or Join')
    await mina.click('selfhost your spaces')
    await setUp(mina, setup)
    await says(mina, 'You haven’t used this server before')
    must((await dialog(mina)).includes(ip), 'it does not name the server')
    await picture(mina, 'trust-1-review')
  })
  await check('it shows what the server answered, and a person who says no trusts nothing', async () => {
    await mina.click('Connect')
    await says(mina, 'Trust this server?')
    await says(mina, 'on your own network')
    await picture(mina, 'trust-2-question')
    await mina.click('Trust server')
    await says(mina, 'This was not confirmed, so the server was not added.')
    must((await mina.consentAnswers()).cancelled === 1, 'the system was not asked')
    must(existsSync(server.file('creator.code')), 'the setup code was used')
    await picture(mina, 'trust-3-declined')
  })
  await check('once trusted it is paired, and a Group is made there', async () => {
    await mina.click('Connect')
    await says(mina, 'Trust this server?')
    await mina.armConsent()
    await mina.click('Trust server')
    await until('the server can be chosen', 40_000, async () => (await dialog(mina)).includes(`Create on ${ip}`) || undefined)
    await mina.fill('Group name', 'Boat club')
    await mina.click(`Create on ${ip}:${server.port}`)
    await mina.openChannel('Boat club', 'general')
    await picture(mina, 'trust-4-group')
  })
  await check('somebody else joins from a fresh app with the invite link, after trusting the server too', async () => {
    invite = await until('there is an invite link', 40_000, async () => {
      const link = await mina.field('Invite link')
      if (link) return link
      if (!(await dialog(mina))) await mina.click('Invite people').catch(() => {})
    })
    await mina.click('Done')
    jo = await fresh('jo')
    await jo.click('Create or Join')
    await jo.click('Join a Group').catch(() => {})
    await jo.fill('Group invitation', invite)
    await jo.click('Review invitation')
    await says(jo, 'You haven’t used this server before')
    await jo.click('Continue')
    await says(jo, 'Trust this server?')
    await jo.armConsent()
    await jo.click('Trust server')
    await jo.fill('Display name', 'Jo')
    await jo.click('Join')
    await says(jo, 'Waiting for approval')
    await picture(jo, 'trust-5-waiting')
    const comparison = await jo.js(`document.querySelector('[role=dialog] code').textContent`)
    shown = mina
    await mina.letIn('Jo', comparison.replace(/\s/g, ''))
    shown = jo
    await jo.click('Check status')
    await jo.openChannel('Boat club', 'general')
    await picture(jo, 'trust-6-joined')
  })
  await check('the server is still known after both the app and the server start again', async () => {
    shown = mina
    await mina.stop()
    await server.stop()
    await server.start()
    await mina.start()
    await mina.openChannel('Boat club', 'general')
    must((await mina.consentAnswers()).confirmed === 0, 'it asked to trust the server again')
  })
  await check('another server at the same address is refused, and never takes its place', async () => {
    await server.stop()
    other.port = server.port
    await other.prepare('IP:' + ip)
    await other.start()
    await mina.click('Create or Join')
    await mina.click('selfhost your spaces')
    await setUp(mina, await other.setup())
    await says(mina, 'identity has changed')
    must(!(await mina.has('Connect')) && !(await mina.has('Trust server')), 'it offers to go on')
    await picture(mina, 'trust-7-changed')
    await other.stop()
    await mina.click('Close')
    await server.start()
    await mina.write('general', 'Still the same boat.')
    await until('the first server takes a message again', 40_000, async () => ((await mina.transcript())?.some((m) => m.text.includes('Still the same boat') && !m.waiting) ? true : undefined))
  })
} catch (error) {
  console.log('stopped:', error.message)
} finally {
  for (const one of [mina, jo, server, other]) await one?.stop().catch((error) => console.log('it did not end:', error.message))
  writeFileSync(join(out, 'trust-log.txt'), said)
  writeFileSync(join(out, 'trust-results.json'), JSON.stringify(results, null, 2))
  rmSync(folder, { recursive: true, force: true })
}
const passed = results.filter((r) => r.passed).length
console.log(`${passed} of 6 passed`)
process.exitCode = passed === 6 ? 0 : 1
