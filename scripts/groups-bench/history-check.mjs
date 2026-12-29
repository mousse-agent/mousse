// Scrolling back in a Group channel, on the real programs together. The built desktop app is Jo, an ordinary member, so
// that losing access can be seen in a window. Mina, who owns the Group, and Sam are native clients. One private Spaces
// server, no keeper. It needs nothing of the Groups client that the pinned one does not have.
//
//   node scripts/groups-bench/history-check.mjs --server <mousse-spaces> --out <folder>
//
// Linux, no display. All people, words and keys are made up. The pictures it takes are of the app itself. What fails is
// made to fail from outside: Jo's way to the server is held or cut, or the server is stopped. Nothing in the app is
// changed. SIMULATED, and only that: the days that messages are old for the end of the retention (`age`).
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { Desktop } from './desktop.mjs'
import { NativeDevice } from './device.mjs'
import { Failed, sleep, until } from './lib.mjs'
import { readChannels } from './record.mjs'
import { Server } from './server.mjs'

const { values: option } = parseArgs({ options: { server: { type: 'string' }, out: { type: 'string' } } })
if (!option.server || !option.out) throw new Error('--server and --out are needed')
const client = join(resolve(import.meta.dirname, '../..'), 'native/spaces-client/target/package/mousse-spaces-client')
const out = resolve(option.out)
mkdirSync(out, { recursive: true })
const folder = mkdtempSync(join(tmpdir(), 'history-'))
const place = (name) => join(folder, name)
const id = () => randomBytes(16).toString('hex')
let said = ''
const log = (who) => (text) => (said += String(text).replace(/^(?=.)/gm, `[${who}] `))
const GROUP = 'Harbour Bakery'
/** Well over the 240 messages a window once stopped at, and more than the 60 it reads to close a gap by itself. */
const FIRST = 300, MISSED = 90
/** So many of the oldest are past the retention in the end. */
const AGED = 200

/** Jo's way to the server: plain bytes both ways, which the TLS between the two goes through unopened. */
class Way {
  pairs = new Set()
  async start(server) {
    this.listener = createServer((down) => {
      down.on('error', () => {})
      if (this.away) return void down.destroy()
      const up = connect(server.port, server.ip)
      const pair = { down, up }
      this.pairs.add(pair)
      const end = () => (down.destroy(), up.destroy(), this.pairs.delete(pair))
      up.on('error', end).on('close', end)
      down.on('close', end)
      down.pipe(up)
      up.on('data', (data) => (this.waiting ? this.waiting.push([down, data]) : down.write(data)))
    })
    this.listener.listen(0, '127.0.0.1')
    await once(this.listener, 'listening')
    this.port = this.listener.address().port
  }
  /** Answers wait until `letThrough`: a slow network. */
  hold() {
    this.waiting = []
  }
  letThrough() {
    const all = this.waiting ?? []
    this.waiting = undefined
    for (const [down, data] of all) down.write(data)
  }
  /** No connection stands and none can be made, until `mend`. */
  cut() {
    this.away = true
    this.waiting = undefined
    for (const { down, up } of this.pairs) down.destroy(), up.destroy()
  }
  mend() {
    this.away = false
  }
  stop() {
    this.cut()
    this.listener?.close()
  }
}

const results = []
async function check(name, act, { stops = false } = {}) {
  const start = Date.now()
  try {
    await act()
    results.push({ name, passed: true, ms: Date.now() - start })
    console.log(`passed  ${name}`)
  } catch (error) {
    results.push({ name, passed: false, why: error.message, ms: Date.now() - start })
    console.log(`FAILED  ${name}\n        ${error.message}\n        on screen: ${await desktop?.js(`document.body.innerText.replace(/\\s+/g, ' ').slice(0, 600)`).catch(() => '?')}`)
    await picture('history-failed-' + results.length).catch(() => {})
    if (stops) throw error
  }
}
const must = (ok, why) => {
  if (!ok) throw new Failed(why)
}

const server = new Server({ binary: resolve(option.server), folder: place('server'), log: log('server') })
const way = new Way()
const desktop = new Desktop({ home: place('jo'), log: log('app') })
let mina, sam
const picture = (name) => desktop.picture(join(out, name + '.png'))

/** What the open channel shows: its messages in order, how far it is scrolled, and what it says above the first one. */
const look = () => desktop.js(`(() => {
  const log = document.querySelector('[role="log"].group-transcript')
  if (!log || log.getAttribute('aria-busy') === 'true') return null
  const line = log.querySelector('.group-earlier')
  return { ids: [...log.querySelectorAll('article[data-message-id]')].map((row) => row.dataset.messageId), top: log.scrollTop,
    line: line?.innerText.trim() ?? '', failed: !!line?.querySelector('[role="alert"]'), removed: log.innerText.includes('Older messages were removed.') }
})()`)
/** Waits for the channel to look so, and gives how it looks then. */
const looks = (what, ms, so, every = 50) => until(what, ms, async () => {
  const now = await look()
  return now && so(now) ? now : undefined
}, every)
/** Turns the wheel over the messages, as a person does. Up is less than zero. */
async function wheel(deltaY) {
  const { x, y } = await desktop.js(`(() => { const r = document.querySelector('.group-transcript').getBoundingClientRect(); if (!r.width) throw new Error('no messages to scroll'); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
  await desktop.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY })
}
/** Scrolls to the top once, and waits for the page that this asks for. */
async function pageBack(before) {
  await wheel(-before.top - 400)
  const now = await looks(`an older page comes before the ${before.ids.length} messages`, 20_000, (now) => now.failed || now.ids[0] !== before.ids[0])
  must(!now.failed, 'an older page could not be loaded: ' + now.line)
  return now
}
/** Scrolls up for as long as the app offers older messages, to the one that is the first. */
async function readBack(first) {
  let now = await looks('older messages are offered', 20_000, ({ ids, line }) => ids[0] === first || !!line)
  while (now.ids[0] !== first) {
    // Between two pages the line can be gone for a moment, while the Group is read again.
    now = await looks('older messages are offered', 20_000, ({ ids, line }) => ids[0] === first || !!line)
    if (now.ids[0] !== first) now = await pageBack(now)
  }
  return looks('nothing older is offered at the first message', 5000, ({ line }) => !line)
}
/** The app shows exactly these messages: none missing, none twice, none in another place. */
function same(shown, wanted) {
  const at = wanted.findIndex((message, i) => shown[i] !== message)
  must(at < 0, `message ${at + 1} of ${wanted.length} is ${shown[at] ? 'another one' : 'missing'}, of ${shown.length} shown`)
  must(shown.length === wanted.length, `${shown.length} messages show, not ${wanted.length}`)
}
/** Two looks at the scrolling a moment apart are the same: it came to rest. */
async function rest() {
  let before
  return looks('the scrolling comes to rest', 5000, (now) => {
    const still = before === now.top
    before = now.top
    return still
  }, 120)
}

const WORDS = ['loaves are in the oven.', 'rolls are ready to go out.', 'boxes went to the school.', 'cakes are cooling on the rack.', 'sacks of flour came in.']
/** Everything written in #orders, in the server's order, whoever's answer came first. */
let written = []
/** Both write at the same time: each number and each writer can be told, and the server's own order counts. */
async function write(count, { from }) {
  const texts = Array.from({ length: count }, (_, i) => `${from + i} ${WORDS[(from + i) % WORDS.length]}`)
  const sent = await Promise.all([mina, sam].map(async (who, side) => {
    const own = texts.filter((_, i) => i % 2 === side)
    const acks = []
    while (own.length) acks.push(...(await Promise.all(own.splice(0, 25).map((text) => say(who, 'orders', text)))))
    return acks
  }))
  written = [...written, ...sent.flat()].sort((a, b) => Number(a.sequence) - Number(b.sequence))
}
/** One message. A server that is busy for a moment is asked again for the same one, as an app does. */
async function say(who, channel, text) {
  const message = { groupId: who.groupId, channelId: who.channels[channel], clientMessageId: id(), text, mentions: [] }
  for (let tries = 1; ; tries++)
    try {
      return await who.device.send(message)
    } catch (error) {
      if (error.code !== 'busy' || tries === 5) throw error
      await sleep(100 * tries)
    }
}
/** A person at a native client, with the Group and the channels as that client names them. */
async function person(name) {
  const device = new NativeDevice({ binary: client, folder: place(name) })
  const { groupId, channels } = await device.group(GROUP)
  return { device, groupId, channels: Object.fromEntries(channels.map((c) => [c.name, c.channelId])), ask: (op, input = {}) => device.request(op, { groupId, ...input }) }
}

/**
 * SIMULATED: the oldest messages were written two days earlier. Only the time the stopped server noted for them is
 * changed, in its own file. Which messages the retention ends is the server's doing, as after two real days.
 */
function age(group, count) {
  const channel = Buffer.from(readChannels(server.data, group).orders, 'hex')
  const db = new DatabaseSync(join(server.data, 'spaces', group, 'space.sqlite'))
  try {
    const { changes } = db.prepare('UPDATE messages SET committed = committed - ? WHERE channel = ? AND seq <= ?').run(2 * 86_400_000, channel, count)
    must(Number(changes) === count, `${changes} messages were made older, not ${count}`)
  } finally {
    db.close()
  }
}

try {
  let group, members
  await check(`the server, the Group and a channel with ${FIRST} messages are there, and the app is open`, async () => {
    await server.prepare()
    await way.start(server)
    const joFolder = await desktop.makeProfile()
    const keys = { mina: await server.keygen('mina.key'), jo: await server.keygen('jo.key'), sam: await server.keygen('sam.key') }
    ;({ group } = await server.makeGroup({ name: GROUP, owner: 'Mina', ownerKey: 'mina.key', member: 'Jo', memberPublicKey: keys.jo }))
    await server.cli(server.data, 'mina.key', group, 'apply', await server.cli('op'), '2', 'member', 'Sam', keys.sam)
    for (const [who, to, port] of [['mina', place('mina')], ['jo', joFolder, way.port], ['sam', place('sam')]]) server.provision(to, { profileId: id(), groups: [group], keys: { [group]: who + '.key' }, port })
    await server.start()
    // Mina's client first: with her first list it signs that this Group is kept by this one server.
    mina = await person('mina')
    for (const name of ['orders', 'notes']) {
      const info = await mina.ask('groups.info')
      members = Object.fromEntries(info.members.map((m) => [m.name, m.memberId]))
      await mina.ask('groups.channels.create', { opId: id(), expectedRevision: info.revision, name, memberIds: Object.values(members), botIds: [] })
    }
    await mina.device.stop()
    ;[mina, sam] = await Promise.all(['mina', 'sam'].map(person))
    await Promise.all([
      (async () => {
        written = [await say(mina, 'orders', 'Welcome to #orders. This is the very first message.')]
        await write(FIRST - 1, { from: 2 })
        for (const text of ['The oven is cleaned on Mondays.', 'Keys are behind the counter.', 'Sam has the spare apron.']) await say(mina, 'notes', text)
      })(),
      desktop.start().then(() => desktop.enter())
    ])
    must(written.length === FIRST && new Set(written.map((m) => m.sequence)).size === FIRST, `${written.length} messages were written`)
  }, { stops: true })
  const all = () => written.map((m) => m.messageId)

  await check('a short channel offers nothing older', async () => {
    const { capabilities } = await desktop.request('groups.capabilities', {})
    must(capabilities.includes('groups.history'), 'this Groups client reads no older messages, so that would say nothing')
    await desktop.openChannel(GROUP, 'notes')
    await looks('its three messages show', 20_000, ({ ids }) => ids.length === 3)
    // Longer than #orders below needs to offer them.
    await sleep(1000)
    await wheel(-400)
    await sleep(500)
    const { ids, line, removed } = await look()
    must(ids.length === 3 && !line && !removed, `${ids.length} messages show, under "${line}"${removed ? ' and a word that some were removed' : ''}`)
    await picture('history-4-short-channel')
  })

  await check('the message being read stays where it is when an older page arrives above it', async () => {
    await desktop.openChannel(GROUP, 'orders')
    let now = await looks('the latest messages show, and older ones are offered', 20_000, ({ ids, line }) => ids.at(-1) === all().at(-1) && !!line)
    must(now.ids.length < FIRST, 'all messages show at once, so that no page would come')
    // Until there is enough above to scroll away from the first message.
    for (let pages = 0; pages < 2; pages++) now = await pageBack(now)
    await rest()
    /** Where the first message that is whole on screen sits, or the one asked for. */
    const at = (message) => desktop.js(`(() => {
      const log = document.querySelector('.group-transcript'), box = log.getBoundingClientRect()
      const row = [...log.querySelectorAll('article[data-message-id]')].find((row) => ${message ? `row.dataset.messageId === ${JSON.stringify(message)}` : `row.querySelector('.group-message-text').getBoundingClientRect().top >= box.top`})
      return { id: row.dataset.messageId, top: row.querySelector('.group-message-text').getBoundingClientRect().top - box.top, scrolled: log.scrollTop }
    })()`)
    way.hold()
    let before
    try {
      const { top } = await look()
      must(top > 250, `the messages scroll by ${top} pixels only`)
      await wheel(150 - top)
      const waiting = await looks('the page is on its way', 5000, ({ line }) => line.startsWith('Loading'))
      must(waiting.ids[0] === now.ids[0], 'the page is there already')
      await rest()
      before = await at()
      await picture('history-2-place-before')
      must((await look()).ids[0] === now.ids[0], 'the page came before the picture')
    } finally {
      way.letThrough()
    }
    await looks('the page arrives', 20_000, ({ ids }) => ids[0] !== now.ids[0])
    await rest()
    const after = await at(before.id)
    await picture('history-3-place-after')
    must(after.scrolled > before.scrolled + 100, `the page took no room above: scrolled ${before.scrolled}, then ${after.scrolled}`)
    must(Math.abs(after.top - before.top) <= 1, `the message being read moved from ${before.top} to ${after.top}`)
    console.log(`        the message was ${before.top.toFixed(1)} from the top, and is ${after.top.toFixed(1)} from it`)
  })

  await check(`scrolling up shows all ${FIRST} messages, up to the very first`, async () => {
    const { ids } = await readBack(all()[0])
    same(ids, all())
    await wheel(-100_000)
    await looks('the first message is on screen', 5000, ({ top }) => top === 0)
    await picture('history-1-top')
  })

  await check(`${MISSED} messages missed while the app was cut off are all reached, with every one before them`, async () => {
    way.cut()
    try {
      await until('the app says that it is not connected', 60_000, async () => (await desktop.reconnecting()) || undefined)
      const last = all().at(-1)
      await write(MISSED, { from: FIRST + 1 })
      must((await look()).ids.at(-1) === last, 'the app shows a message that it can not have')
    } finally {
      way.mend()
    }
    await looks('the latest message shows', 60_000, ({ ids }) => ids.at(-1) === all().at(-1))
  })

  await check('a page that can not be loaded says so and keeps what shows, and Retry loads it', async () => {
    const before = await looks('older messages are offered', 20_000, ({ line, failed }) => !!line && !failed)
    await server.stop()
    age(group, AGED)
    await wheel(-before.top - 400)
    const failed = await looks('the app says that it failed', 60_000, (now) => now.failed)
    same(failed.ids, before.ids)
    must(failed.line.includes('Couldn’t load earlier messages.') && failed.line.includes('Retry'), 'the app says ' + failed.line)
    await picture('history-5-retry')
    await server.start()
    await desktop.click('Retry', 10_000, '.group-earlier')
    const now = await looks('the page is loaded', 30_000, ({ ids }) => ids[0] !== before.ids[0])
    same(now.ids.slice(-before.ids.length), before.ids)
  })

  await check(`after both, scrolling up shows all ${FIRST + MISSED} messages once and in order`, async () => {
    must(written.length === FIRST + MISSED, `${written.length} messages were written`)
    same((await readBack(all()[0])).ids, all())
  })

  await check(`once the retention ends for ${AGED} messages, they leave the screen and can not be loaded`, async () => {
    // Her client connects again after the server was away.
    const { revision } = await until('Mina reads the Group', 30_000, () => mina.ask('groups.info'))
    await mina.ask('groups.retention', { opId: id(), expectedRevision: revision, retentionDays: 1 })
    const kept = all().slice(AGED)
    same((await looks('the first message kept is the first that shows', 30_000, ({ ids }) => ids[0] === kept[0])).ids, kept)
    await wheel(-100_000)
    await looks('the app says that older ones were removed', 10_000, ({ top, removed, line }) => top === 0 && removed && !line)
    await wheel(-400)
    await sleep(1000)
    same((await look()).ids, kept)
    await picture('history-6-retention-end')
    const own = (await desktop.request('groups.list', {})).groups.find((g) => g.name === GROUP)
    const { messages } = await desktop.request('groups.history', { groupId: own.groupId, channelId: mina.channels.orders, before: written[AGED].sequence })
    must(!messages.length, `Jo still gets ${messages.length} messages from before`)
  })

  await check('once Jo is taken out, no message stays and none can be loaded', async () => {
    const own = (await desktop.request('groups.list', {})).groups.find((g) => g.name === GROUP)
    const { revision } = await mina.ask('groups.info')
    await mina.ask('groups.channels.update', { opId: id(), expectedRevision: revision, channelId: mina.channels.orders, name: 'orders', memberIds: [members.Mina, members.Sam], botIds: [] })
    const left = () => desktop.js(`[...document.querySelectorAll('[data-message-id]')].filter((row) => ${JSON.stringify(all())}.includes(row.dataset.messageId)).length`)
    await until('the messages leave the window', 30_000, async () => (await left()) === 0 || undefined)
    const asked = (method, input = {}) => desktop.js(`window.mousse.platformRequest.request(${JSON.stringify(method)}, ${JSON.stringify({ groupId: own.groupId, channelId: mina.channels.orders, ...input })}).then((reply) => JSON.stringify(reply), (error) => error.code)`)
    const [history, open, kept] = [await asked('groups.history', { before: written.at(-1).sequence }), await asked('groups.open'), await asked('groups.cached')]
    must(history === 'access_denied' && open === 'access_denied', `Jo gets ${history.slice(0, 80)} and ${open.slice(0, 80)}`)
    must(kept === '{"page":null}', 'this computer still keeps ' + kept.slice(0, 80))
    await sleep(1500)
    must((await left()) === 0, 'a message came back')
    must(!(await desktop.has('Open #orders')), 'the channel is still listed')
  })
} catch (error) {
  console.log('stopped:', error.message)
  if (!results.some((r) => !r.passed)) results.push({ name: 'the run', passed: false, why: error.message })
} finally {
  for (const [what, end] of [['a client', () => mina?.device.stop()], ['a client', () => sam?.device.stop()], ['the app', () => desktop.stop()], ['the way', () => way.stop()], ['the server', () => server.stop()]])
    await Promise.resolve().then(end).catch((error) => console.log(`${what} did not end:`, error.message))
  writeFileSync(join(out, 'history-log.txt'), said)
  writeFileSync(join(out, 'history-results.json'), JSON.stringify(results, null, 2))
  rmSync(folder, { recursive: true, force: true })
}
const failed = results.filter((r) => !r.passed)
console.log(failed.length ? `${failed.length} of ${results.length} failed` : `all ${results.length} passed`)
process.exit(failed.length ? 1 : 0)
