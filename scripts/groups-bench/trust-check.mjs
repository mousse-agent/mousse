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
const says = (app, words, ms = 25_000, where = '[role=dialog]') =>
  until(`${where} says "${words}"`, ms, async () => ((await app.js(`document.querySelector(${JSON.stringify(where)})?.innerText ?? ''`)).includes(words) ? true : undefined))
const picture = (app, name) => app.picture(join(out, name + '.png'))

// Every app that was begun, also one that never got ready: what is not stopped keeps this script from ending.
const apps = []
async function fresh(name) {
  const app = new Desktop({ home: join(folder, name), log: log(name) })
  apps.push(app)
  const groups = await app.makeProfile()
  must(!existsSync(join(groups, 'profile.json')), `${name} has a Groups profile before anything was asked`)
  shown = app
  await app.start()
  await app.enter()
  // The window prepares the profile by itself. Asking for it here would hide a window that never does.
  await until(`${name}'s window prepared its Groups profile`, 30_000, () => existsSync(join(groups, 'profile.json')) || undefined)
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
// The click that opens the dialog can return before React has mounted its tabs.
async function openInvitation(app, link) {
  await app.click('Create or Join')
  await app.click('Join a Group', 20_000, '[role="dialog"]')
  await app.fill('Group invitation', link)
  await app.click('Review invitation')
}

let mina, jo, mina2, unapproved, invite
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
    await until('Boat club opens', 40_000, async () =>
      ((await mina.shows('Boat club', 'general')) && (await mina.transcript()) !== null) || undefined)
    // offerInvite opens "Invite people" automatically on a new Group; take the link and close it before clicking the sidebar.
    invite = await until('there is an invite link', 40_000, async () => {
      const link = await mina.field('Invite link')
      if (link) return link
      if (!(await dialog(mina))) await mina.click('Invite people').catch(() => {})
    })
    await mina.click('Done', 20_000, '[role="dialog"]')
    await mina.openChannel('Boat club', 'general')
    await picture(mina, 'trust-4-group')
  })
  await check('somebody else joins from a fresh app with the invite link, after trusting the server too', async () => {
    jo = await fresh('jo')
    await openInvitation(jo, invite)
    await says(jo, 'You haven’t used this server before')
    await jo.click('Continue')
    await says(jo, 'Trust this server?')
    await jo.armConsent()
    await jo.click('Trust server')
    await jo.fill('Display name', 'Jo')
    await jo.click('Join')
    await says(jo, 'Waiting for approval')
    await picture(jo, 'trust-5-waiting')
    const comparison = await jo.js(`document.querySelector('[role=dialog] code')?.textContent?.trim()`)
    must(comparison, 'the join dialog shows no code')
    shown = mina
    await mina.letIn('Jo', comparison.replace(/\s/g, ''))
    shown = jo
    await jo.click('Check status')
    await jo.openChannel('Boat club', 'general')
    await picture(jo, 'trust-6-joined')
  })
  await check('a second computer is added with a device link, counts as one member, and an unapproved app cannot open the Group', async () => {
    shown = mina
    await mina.click('Group settings')
    if (!(await mina.has('Add a device'))) await mina.click('Advanced')
    await mina.click('Add a device')
    const deviceLink = await until('there is a device link', 20_000, async () => (await mina.field('Device link')) || undefined)
    const serverFp = await mina.js(`document.querySelector('aside[aria-label="Group settings"] code')?.textContent?.trim()`)
    must(serverFp && /^[a-f0-9]{64}$/i.test(serverFp), 'Mina does not show the server fingerprint')

    mina2 = await fresh('mina2')
    await openInvitation(mina2, deviceLink)
    await says(mina2, 'Review device link')
    await says(mina2, 'You haven’t used this server before')
    must((await dialog(mina2)).includes(serverFp), 'the device link names another server fingerprint')
    await mina2.click('Continue')
    await says(mina2, 'Trust this server?')
    await mina2.armConsent()
    await mina2.click('Trust server')
    await says(mina2, 'Waiting for approval')
    await picture(mina2, 'trust-device-waiting')
    const deviceCode = await until('the second computer shows its code', 20_000, async () => (await mina2.js(`document.querySelector('[role=dialog] code')?.textContent?.trim()`)) || undefined)
    const groupedCode = deviceCode.replace(/\s/g, '').toUpperCase().match(/.{1,4}/g)?.join(' ') ?? ''
    must(groupedCode, 'the second computer code is empty')

    shown = mina
    await mina.click('Check requests')
    await mina.click('Add device with code ' + groupedCode)
    await until('the second device is approved', 30_000, async () => ((await mina.has('Add device with code ' + groupedCode)) ? undefined : true))
    await mina.click('Close Group settings')

    shown = mina2
    await mina2.click('Check status')
    await mina2.openChannel('Boat club', 'general')
    await picture(mina2, 'trust-device-joined')

    const { groups } = await mina.request('groups.list', {})
    const club = groups.find((g) => g.name === 'Boat club')
    must(club, 'Boat club is missing from groups.list')
    const info = await mina.request('groups.info', { groupId: club.groupId })
    must(info.members.length === 2, `Mina should still count as one member (expected 2, got ${info.members.length})`)

    shown = mina
    await mina.click('Group settings')
    if (!(await mina.has('Add a device'))) await mina.click('Advanced')
    await mina.click('Add a device')
    const unusedLink = await until('there is another device link', 20_000, async () => (await mina.field('Device link')) || undefined)
    await mina.click('Close Group settings')

    unapproved = await fresh('unapproved')
    await openInvitation(unapproved, unusedLink)
    await says(unapproved, 'Review device link')
    await unapproved.click('Continue')
    await says(unapproved, 'Trust this server?')
    await unapproved.armConsent()
    await unapproved.click('Trust server')
    await says(unapproved, 'Waiting for approval')
    await unapproved.click('Check status')
    await says(unapproved, 'Waiting for approval')
    const unseen = await unapproved.request('groups.list', {})
    must(!unseen.groups.some((g) => g.name === 'Boat club'), 'an unapproved app lists Boat club')
    const refused = await unapproved.request('groups.info', { groupId: club.groupId }).then(() => false, () => true)
    must(refused, 'an unapproved app can read Boat club')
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
    await says(mina, 'match a server you already trust')
    must(!(await mina.has('Connect')) && !(await mina.has('Trust server')), 'it offers to go on')
    await picture(mina, 'trust-7-changed')
    await other.stop()
    await mina.click('Close')
    await server.start()
    await mina.write('general', 'Still the same boat.')
    // This computer has no keyring to keep an unsent message in, and the app asks first. Mina sends it all the same.
    await says(mina, 'has no keyring to keep an unsent message safe', 20_000, '.group-conversation')
    await mina.click('Send anyway')
    await until('the first server takes a message again', 40_000, async () => ((await mina.transcript())?.some((m) => m.text.includes('Still the same boat') && !m.waiting) ? true : undefined))
    // Jo's app was open the whole time, while the server was away and another one stood in its place.
    shown = jo
    await until('Jo reads it, without starting again', 60_000, async () => ((await jo.transcript())?.some((m) => m.text.includes('Still the same boat')) ? true : undefined))
    shown = mina
  })
} catch (error) {
  console.log('stopped:', error.message)
} finally {
  await Promise.all([...apps, server, other].map((one) => one.stop().catch((error) => console.log('it did not end:', error.message))))
  writeFileSync(join(out, 'trust-log.txt'), said)
  writeFileSync(join(out, 'trust-results.json'), JSON.stringify(results, null, 2))
  rmSync(folder, { recursive: true, force: true })
}
const passed = results.filter((r) => r.passed).length
console.log(`${passed} of 7 passed`)
process.exit(passed === 7 ? 0 : 1)
