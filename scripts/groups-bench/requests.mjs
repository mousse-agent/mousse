// How long the desktop app takes for what a person does in a Group, and what it asks of the server for it: every request
// between the app and its Groups client is noted (request-log.mjs). The server is this far away: 35 and 200 ms there and
// back, each in a network of its own that nothing outside is part of. Both are measured at once, side by side.
//
// It measures and judges nothing: it fails only when something does not come at all.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { needSpace, preparedBuilds, revision, root, withBuilds, work } from './builds.mjs'
import { Desktop } from './desktop.mjs'
import { NativeDevice } from './device.mjs'
import { Keyring, needKeyring } from './keyring.mjs'
import { Failed, Missing, own, plainEnv, run as call, sleep, until } from './lib.mjs'
import { openRun } from './report.mjs'
import { Server } from './server.mjs'
import { session } from './session.mjs'

const DELAYS = [35, 200]
const LONGEST = 12 * 60_000
/** How long somebody waits for one thing before it counts as not coming. */
const PATIENCE = 150_000
/** Nothing was asked for this long: what an action led to is over. Longer than the app takes between two requests. */
const QUIET = 1500
const GROUP = 'Harbour Bakery'
const NEEDS = { '/usr/bin/unshare': 'util-linux', '/usr/bin/openssl': 'openssl', '/usr/bin/setpriv': 'util-linux' }

export function runRequests({ delay }) {
  const delays = delay === undefined ? DELAYS : [Number(delay)]
  if (!delays.every((ms) => ms >= 0 && ms <= 2000)) throw new Missing('--delay takes milliseconds there and back, up to 2000')
  return withBuilds('use', () => bench(delays))
}

async function bench(delays) {
  const needs = preparedBuilds(['desktop', 'server'])
  needKeyring()
  for (const [file, name] of Object.entries(NEEDS)) if (!existsSync(file)) throw new Missing(`${file} was not found (${name})`)
  for (const [path, gigabytes] of [[tmpdir(), 2], [root, 5]]) needSpace(path, gigabytes)
  await call('/usr/bin/unshare', ['-Urn', '/bin/sh', '-c', apart(35)], { env: ENV }).catch((error) => {
    throw new Missing(`a network of its own with a delay cannot be made here (${error.message}). It needs user namespaces, ip and tc`)
  })

  const { out, ending, report, say, place, logTo, step, close, id } = openRun()
  Object.assign(report, { server: 'private', scenario: 'requests', tested: { bench: await revision(root), ...needs.builds }, delays: {} })
  say(`Groups bench ${id}, requests at ${delays.join(' and ')} ms`)
  // Beside the checkout's own app, whose files these are: links, so that nothing is there twice.
  const copies = join(work, 'apps', id)
  const running = []
  const measure = (ms) => step(`At ${ms} ms there and back`, 'desktop screen', async () => {
    const copy = join(copies, String(ms))
    mkdirSync(copy, { recursive: true })
    await call('/usr/bin/cp', ['-al', join(root, 'out'), join(copy, 'out')])
    const log = logTo(`at-${ms}`)
    const result = join(place(String(ms)), 'result.json')
    const options = { folder: place(String(ms)), copy, client: needs.client, server: needs.server, result, picture: join(out, `at-${ms}.png`) }
    // The second one is this person again and no root, as the app and D-Bus expect.
    const inside = `${apart(ms)} && exec unshare -U --map-user=${process.getuid()} --map-group=${process.getgid()} "$@"`
    const child = own('/usr/bin/unshare', ['-Urn', '/bin/sh', '-c', inside, 'sh', process.execPath, import.meta.filename, JSON.stringify(options)], { env: { ...ENV, TMPDIR: tmpdir() }, log })
    running.push(child)
    // A run that is cut off does not wait for it.
    ending.signal.addEventListener('abort', () => void child.stop().catch(() => {}))
    await child.ended
    if (!existsSync(result)) throw new Failed(`the measuring at ${ms} ms ended without a word`)
    const { problem, ...found } = JSON.parse(readFileSync(result, 'utf8'))
    report.delays[ms] = found
    if (problem) throw new Failed(`at ${ms} ms: ${problem}`)
  })
  const { error, trouble } = await session({
    ending,
    longest: LONGEST,
    work: async () => {
      const done = await Promise.allSettled(delays.map(measure))
      for (const { status, reason } of done) if (status === 'rejected') throw reason
    },
    cleanUp: {
      ...Object.fromEntries(delays.map((ms, i) => [`the app at ${ms} ms`, () => running[i]?.stop(40_000)])),
      'the copies of the app': () => rmSync(copies, { recursive: true, force: true })
    }
  })
  return close({ error, trouble, summary: table })
}

const ENV = { ...plainEnv(), PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }
/** What gives the loopback of a new network this delay: half of it on each way. */
const apart = (ms) => `ip link set lo up && tc qdisc add dev lo root netem delay ${ms * 500}us limit 100000`

const seconds = (ms) => (ms === undefined || ms === null ? 'never' : (ms / 1000).toFixed(2) + ' s')

/** The report in a few lines, for whoever ran it. */
export function table({ result, problem, delays }) {
  const lines = result === 'passed' ? [] : [`${result.toUpperCase()}: ${problem}`]
  for (const [ms, { actions }] of Object.entries(delays)) {
    lines.push('', `At ${ms} ms there and back, from the press:`)
    for (const { name, times, requests } of actions) {
      const counts = Object.entries(Object.groupBy(requests, ({ op }) => op)).map(([op, all]) => [op.replace(/^groups\./, ''), all.length]).sort(([, a], [, b]) => b - a)
      lines.push(`  ${name}`, `    ${Object.entries(times).map(([what, at]) => `${what} ${seconds(at)}`).join(', ')}`,
        `    ${requests.length} ${requests.length === 1 ? 'request' : 'requests'}, ${seconds(requests.reduce((sum, one) => sum + (one.ms ?? 0), 0))} in all: ${counts.map(([op, n]) => (n > 1 ? `${op} ${n}` : op)).join(', ')}`)
    }
  }
  return lines
}

/**
 * Notes in the page itself, to the millisecond, what the open channel shows whenever that changes, and what is pressed.
 * A message counts once it has no clock any more.
 */
const WATCH_SCREEN = `(() => {
  const seen = (window.__seen = [])
  let last = ''
  const look = () => {
    const header = document.querySelector('.group-conversation .chat-conversation-header')
    const now = {
      channel: header?.querySelector('h1')?.textContent ?? '',
      // Only what was read about the channel can be opened from its name.
      details: !!header?.querySelector('h1 button'),
      readers: header?.querySelector('.group-audience')?.textContent ?? '',
      texts: [...document.querySelectorAll('article[data-message-id]')].filter((row) => !row.querySelector('[aria-label="Sending"], [role="alert"]')).map((row) => row.querySelector('.group-message-text')?.textContent ?? '')
    }
    const said = JSON.stringify(now)
    if (said !== last) seen.push({ at: Date.now(), ...now })
    last = said
  }
  new MutationObserver(look).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true })
  for (const type of ['click', 'keydown']) window.addEventListener(type, (event) => {
    const it = event.target.closest?.('button,textarea')
    seen.push({ at: Date.now(), pressed: event.key ?? it?.getAttribute('aria-label') ?? it?.textContent.trim() })
  }, true)
})()`
const named = ({ readers }) => / can read this$/.test(readers)

/** One delay, inside its own network: what `bench` starts for it. */
async function measured({ folder, copy, client, server: binary, result, picture }) {
  const place = (name) => (mkdirSync(join(folder, name), { recursive: true, mode: 0o700 }), join(folder, name))
  const say = (who) => (text) => process.stdout.write(`${who}: ${text}`)
  const id = () => randomBytes(16).toString('hex')
  const notes = join(folder, 'requests.jsonl')
  const actions = []
  const server = new Server({ binary, folder: place('server'), log: say('server') })
  const keyring = new Keyring({ home: place('k'), log: say('keyring') })
  const desktop = new Desktop({ home: place('jo'), log: say('app'), keyring, copy })
  let mina
  const heard = []

  /** Every request so far, with its time and how long its answer took. */
  function requests() {
    const all = new Map()
    for (const line of existsSync(notes) ? readFileSync(notes, 'utf8').split('\n').slice(0, -1) : []) {
      const { at, id, op, channelId, re, error, size } = JSON.parse(line)
      if (op && op !== 'hello') all.set(id, { op, channelId, at })
      const asked = all.get(re)
      if (asked) Object.assign(asked, { ms: at - asked.at, error, size })
    }
    return [...all.values()]
  }
  const quiet = () => until('the app asks for nothing more', PATIENCE, () => {
    const all = requests()
    return (all.length && all.every(({ at, ms }) => ms !== undefined && Date.now() - at - ms > QUIET)) || undefined
  })
  const seen = () => desktop.js('window.__seen')
  /** The first time the screen showed that, after `from`, or undefined when it did not in time. */
  const shows = (from, so, ms = PATIENCE) => until('it shows', ms, async () => (await seen()).find((one) => one.at >= from && one.texts && so(one))?.at).catch(() => undefined)
  const pressed = async (from, what) => (await seen()).findLast((one) => one.at >= from && one.pressed === what)?.at
  /** Everything asked from `from` until the app is quiet again belongs to the action. */
  async function action(name, from, times) {
    await quiet()
    const { press } = times
    delete times.press
    actions.push({
      name,
      times: Object.fromEntries(Object.entries(times).map(([what, at]) => [what, at === undefined ? null : at - press])),
      requests: requests().filter(({ at }) => at >= from).map(({ at, ...one }) => ({ after: at - press, ...one })),
      header: (await seen()).filter((one) => one.at >= press && one.readers).filter((one, i, all) => one.readers !== all[i - 1]?.readers).map(({ at, readers }) => ({ after: at - press, readers }))
    })
  }
  /**
   * Presses a channel as soon as the started app lists it and has asked for its live updates. The app's client answers
   * nothing else until it has set them up. `Desktop.click` waits until a control stands still: too long for this.
   */
  async function pressDuringSetUp(channel, from) {
    const press = (label) => desktop.js(`(() => { const it = document.querySelector('.groups-tree section[aria-label="${GROUP}"] [aria-label="${label}"]'); it?.click(); return !!it })()`)
    await until('the Group opens in the list', PATIENCE, async () => (await press('Expand ' + GROUP)) || undefined, 5)
    await until('the app asks for its live updates', PATIENCE, () => requests().some(({ op, at }) => op === 'groups.watch' && at >= from) || undefined, 5)
    await until(`#${channel} is listed`, PATIENCE, async () => (await press('Open #' + channel)) || undefined, 5)
  }
  async function opens(name, channel, from, open = () => desktop.openChannel(GROUP, channel, PATIENCE)) {
    await open()
    const press = await pressed(from, 'Open #' + channel)
    const here = (so) => (one) => one.channel === '#' + channel && so(one)
    const messages = await shows(press, here(({ texts }) => texts.length > 0))
    if (!messages) throw new Failed(`#${channel} shows no messages`)
    await action(name, from, { press, messages, details: await shows(press, here(({ details }) => details)), readers: await shows(press, here(named)) })
  }

  let problem
  try {
    await keyring.start()
    await server.prepare()
    // A program with the client's name that notes what goes through it.
    writeFileSync(join(folder, 'client'), `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dirname, 'request-log.mjs')}' '${client}' '${notes}' "$@"\n`, { mode: 0o700 })
    desktop.replaceClient(join(folder, 'client'))
    const joFolder = await desktop.makeProfile()
    const keys = { mina: await server.keygen('mina.key'), jo: await server.keygen('jo.key') }
    const { group } = await server.makeGroup({ name: GROUP, owner: 'Mina', ownerKey: 'mina.key', member: 'Jo', memberPublicKey: keys.jo })
    for (const [who, to] of [['mina', place('mina')], ['jo', joFolder]]) server.provision(to, { profileId: id(), groups: [group], keys: { [group]: who + '.key' } })
    await server.start()
    mina = new NativeDevice({ binary: client, folder: place('mina'), onEvent: (event) => heard.push({ at: Date.now(), ...event }) })
    const { groupId } = await mina.group(GROUP)
    const { members } = await mina.request('groups.info', { groupId })
    for (const name of ['design', 'orders']) {
      const { revision } = await mina.request('groups.info', { groupId })
      await mina.request('groups.channels.create', { groupId, opId: id(), expectedRevision: revision, name, memberIds: members.map(({ memberId }) => memberId), botIds: [] })
    }
    const { channels } = await mina.group(GROUP)
    const { channelId } = channels.find(({ name }) => name === 'design')
    for (const [channel, texts] of Object.entries({
      design: ['The room for the workshop is booked, 10 to 4.', 'I can print the posters on Friday, before noon.', 'A3 is fine for the shop.', 'Which poster do you like?'],
      general: ['The new oven arrives on Tuesday.', 'Then we open an hour later.'],
      orders: ['Twelve loaves for the school, by eight.', 'They pay at the end of the month.']
    })) for (const text of texts) await mina.write(text, { group: GROUP, channel })
    await mina.request('groups.watch', { groupId, channelIds: channels.map((one) => one.channelId) })

    await desktop.start()
    await desktop.js(WATCH_SCREEN)
    await desktop.enter()
    await opens('The first channel, right after the start', 'design', 0)
    let from = Date.now()
    await opens('A second channel', 'general', from)

    await desktop.openChannel(GROUP, 'design', PATIENCE)
    await quiet()
    from = Date.now()
    const mine = 'The blue one is easier to read from the street.'
    await desktop.write('design', mine)
    const press = await pressed(from, 'Enter')
    const sent = await shows(press, ({ texts }) => texts.includes(mine))
    const there = await until("the other one's client hears of the message", PATIENCE, () => heard.find((one) => one.at >= press && one.reason === 'messages' && one.channelId === channelId && one.messages.some(({ text }) => text === mine))?.at)
    if (!(await mina.messages({ group: GROUP, channel: 'design' })).some(({ text }) => text === mine)) throw new Failed('the message from the app did not arrive')
    await action('A message from the app', from, { press, 'sent': sent, "at the other one's client": there })

    from = Date.now()
    const theirs = 'Then the blue one it is.'
    await mina.write(theirs, { group: GROUP, channel: 'design' })
    const shown = await shows(from, ({ texts }) => texts.includes(theirs))
    if (!shown) throw new Failed('the message to the app did not arrive')
    await action('A message to the app', from, { press: from, 'on the screen': shown })
    await desktop.picture(picture)

    await desktop.stop()
    rmSync(notes)
    from = Date.now()
    await desktop.start()
    await desktop.js(WATCH_SCREEN)
    await desktop.enterAgain()
    await opens('A channel never opened, pressed while the app that started again sets up its live updates', 'orders', from, () => pressDuringSetUp('orders', from))
  } catch (error) {
    problem = error.message
    await desktop.picture(picture).catch(() => {})
  }
  const trouble = []
  for (const end of [() => mina?.stop(), () => desktop.stop(), () => keyring.stop(), () => server.stop()]) await Promise.resolve().then(end).catch((error) => trouble.push(error.message))
  writeFileSync(result, JSON.stringify({ actions, problem: [problem, ...trouble].filter(Boolean).join('; ') || undefined }))
}

if (import.meta.main) {
  await measured(JSON.parse(process.argv[2]))
  await sleep(0)
  process.exit()
}
