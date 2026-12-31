// What can go wrong with files in a Group channel, on the real programs together. The built desktop app is Jo, an
// ordinary member, whose way to the server goes through the bench's relay (relay.mjs). Mina, who owns the Group, and Sam
// are native clients. One private Spaces server, no keeper. What fails is made to fail from outside: Jo's connection is
// held, cut, or loses an answer. Nothing in the app is changed.
//
//   node scripts/groups-bench/files-check.mjs --server <mousse-spaces> --out <folder>
//
// Linux, no display. All people, words, files and keys are made up. The pictures it takes are of the app itself.
// SIMULATED, and only that: the last step of a download. A headless app has no place to ask where to save a file, so what
// the app hands to the system to be saved is caught there and measured (`catchSaves`). And a picture is pasted as the
// window's own paste event with a picture in it, not from the system's clipboard (`pastePicture`).
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { encodeCbor } from './cbor.mjs'
import { Desktop } from './desktop.mjs'
import { NativeDevice } from './device.mjs'
import { GnomeKeyring } from './keyring.mjs'
import { Failed, sleep, until } from './lib.mjs'
import { reading, same } from './reading.mjs'
import { Relay } from './relay.mjs'
import { Server } from './server.mjs'

const { values: option } = parseArgs({ options: { server: { type: 'string' }, out: { type: 'string' } } })
if (!option.server || !option.out) throw new Error('--server and --out are needed')
const client = join(resolve(import.meta.dirname, '../..'), 'native/spaces-client/target/package/mousse-spaces-client')
const out = resolve(option.out)
mkdirSync(out, { recursive: true })
const folder = mkdtempSync(join(tmpdir(), 'files-'))
const place = (name) => join(folder, name)
const id = () => randomBytes(16).toString('hex')
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
let said = ''
const log = (who) => (text) => (said += String(text).replace(/^(?=.)/gm, `[${who}] `))
const began = Date.now()
const GROUP = 'Harbour Bakery'
const NEEDED = ['groups.files.begin', 'groups.files.part', 'groups.files.read']
/** The most bytes one request carries. */
const CHUNK = 128 * 1024
/** Of a file that takes long enough to be cut in the middle. */
const LARGE = 40 * 1024 * 1024
/** Ordinary messages on each side of the long list: more than two pages of 12. */
const AROUND = 30
/** The app has to answer within this, also while it draws the long list. */
const PROMPT_MS = 1000

// The long list. Its signed record is what bounds it (docs/groups-files-reactions.md in mousse-spaces, "Signed file
// record"): 160 KiB, of which the client keeps 128 bytes for the signature around it.
const RECORD = 160 * 1024, ENVELOPE = 128
const TYPE = 'x/y'
/** So many different files are uploaded; a message may name the same one again, and each counts in full. */
const DIFFERENT = 600
const tiny = (n) => ({ name: (36 + n).toString(36).padStart(2, '0'), bytes: Buffer.from([n % 256]) })
/** The record of a message with `count` of them, as its author signs it. Only its size is used. */
const recordSize = (count) => encodeCbor(new Map([
  [1, 'mousse-spaces-message-files-v1'], [2, 1], [3, Buffer.alloc(16)], [4, Buffer.alloc(16)], [5, Buffer.alloc(16)], [6, Buffer.alloc(32)], [7, Buffer.alloc(65)],
  [8, Array.from({ length: count }, () => new Map([[1, 'ab'], [2, TYPE], [3, 1], [4, Buffer.alloc(32)]]))], [9, 0]
])).length
/** The most that fit. */
const MOST = (() => {
  const each = recordSize(1001) - recordSize(1000)
  let count = Math.floor((RECORD - ENVELOPE - recordSize(1000)) / each) + 1000
  while (recordSize(count) + ENVELOPE > RECORD) count--
  while (recordSize(count + 1) + ENVELOPE <= RECORD) count++
  return count
})()

const results = []
async function check(name, act, { stops = false } = {}) {
  const start = Date.now()
  try {
    await act()
    results.push({ name, passed: true, ms: Date.now() - start })
    console.log(`passed  ${name} (${((Date.now() - start) / 1000).toFixed(1)} s)`)
  } catch (error) {
    results.push({ name, passed: false, why: error.message, ms: Date.now() - start })
    console.log(`FAILED  ${name}\n        ${error.message}\n        on screen: ${await desktop?.js(`document.body.innerText.replace(/\\s+/g, ' ').slice(0, 600)`).catch(() => '?')}`)
    await picture('files-failed-' + results.length).catch(() => {})
    if (stops) throw error
  } finally {
    // What a step did to the way must not reach the next one.
    way.mend()
    way.letThrough()
    way.reach()
  }
}
const must = (ok, why) => {
  if (!ok) throw new Failed(why)
}
const note = (text) => console.log('        ' + text)
const refusal = (promise) => promise.then(() => 'answered', (error) => error.code ?? error.message)

const server = new Server({ binary: resolve(option.server), folder: place('server'), log: log('server') })
const way = new Relay({ device: 'app', server })
const keyring = new GnomeKeyring({ home: place('k'), log: log('keyring') })
let desktop, mina, sam, skipped
const picture = (name) => desktop.picture(join(out, name + '.png'))

/** A person at a native client, with the Group and the channels as that client names them. */
async function person(name) {
  const device = new NativeDevice({ binary: client, folder: place(name) })
  const { groupId, channels } = await device.group(GROUP)
  return { device, groupId, channels: Object.fromEntries(channels.map((c) => [c.name, c.channelId])), ask: (op, input = {}) => device.request(op, { groupId, ...input }) }
}
/** One message. A server that is busy for a moment is asked again for the same one, as an app does. */
async function say(who, channel, text, more = {}) {
  const message = { channelId: who.channels[channel], clientMessageId: id(), text, mentions: [], ...more }
  for (let tries = 1; ; tries++)
    try {
      return await who.ask('groups.send', message)
    } catch (error) {
      if (error.code !== 'busy' || tries === 5) throw error
      await sleep(100 * tries)
    }
}
/** `count` ordinary messages from both at the same time. Gives their IDs in the server's order. */
async function chatter(count, what) {
  const texts = Array.from({ length: count }, (_, i) => `${what} ${i + 1}`)
  const acks = await Promise.all(texts.map((text, i) => say(i % 2 ? sam : mina, 'scans', text)))
  return acks.sort((a, b) => Number(a.sequence) - Number(b.sequence)).map((ack) => ack.messageId)
}
/** Every message Mina reads in #orders, the oldest first. */
async function orders() {
  const channelId = mina.channels.orders
  let { messages } = await mina.ask('groups.open', { channelId })
  for (let page = messages; page.length && page[0].sequence !== '1'; ) {
    ;({ messages: page } = await mina.ask('groups.history', { channelId, before: page[0].sequence }))
    messages = [...page, ...messages]
  }
  return messages
}
const withText = async (text) => (await orders()).filter((message) => message.text === text)

/** Attaches a file in the app's message box, as the file dialog would, and waits until it can go. */
async function attach(name, bytes) {
  writeFileSync(place(name), bytes)
  const { result } = await until('files can be attached', 30_000, async () => {
    const found = await desktop.send('Runtime.evaluate', { expression: `document.querySelector('.group-input-area input[type=file]')` })
    return found.result.objectId ? found : undefined
  })
  await desktop.send('DOM.setFileInputFiles', { files: [place(name)], objectId: result.objectId })
  const box = `document.querySelector('.group-input-area .composer-attachments')?.innerText ?? ''`
  await until(`${name} is in the box`, 10_000, async () => (await desktop.js(box)).includes(name) || undefined)
  await until(`${name} is ready`, 90_000, async () => {
    const now = await desktop.js(box)
    if (now.includes('Not added')) throw new Failed(`the app did not take ${name}`)
    return !now.includes('Adding') || undefined
  })
}
/** Pastes a picture into the open message box, as a screenshot comes: a PNG without a name of its own. */
const pastePicture = () => desktop.js(`(async () => {
  const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 200 })
  const draw = canvas.getContext('2d')
  draw.fillStyle = '#2f6f4f'
  draw.fillRect(0, 0, 320, 200)
  draw.fillStyle = '#fff'
  draw.font = '28px sans-serif'
  draw.fillText('Open from 7', 70, 110)
  const png = await new Promise((done) => canvas.toBlob(done, 'image/png'))
  const clipboardData = new DataTransfer()
  clipboardData.items.add(new File([png], 'image.png', { type: 'image/png' }))
  const box = document.querySelector('.group-input-area textarea')
  box.focus()
  box.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
})()`)
/** Makes the window as narrow as the app lets it be (`minWidth` in src/main/index.ts), or as it was. */
const narrow = (on) => on
  ? desktop.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 700, deviceScaleFactor: 1, mobile: false })
  : desktop.send('Emulation.clearDeviceMetricsOverride')
/** Whether Attach is drawn whole inside the window, and can be pressed. */
const canAttach = () => desktop.js(`(() => {
  const button = document.querySelector('.group-input-area button[aria-label="Attach files"]')
  if (!button?.checkVisibility() || button.disabled) return false
  const { left, right, top, bottom, width } = button.getBoundingClientRect()
  const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
  return width > 0 && left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight && button.contains(hit)
})()`)
/** Jo's message with these words, as the app shows it now. */
const own = async (text) => {
  const rows = ((await desktop.transcript()) ?? []).filter((row) => row.text === text)
  must(rows.length < 2, `the app shows "${text}" ${rows.length} times`)
  return rows[0]
}
/** Waits until Jo's message arrived. By itself, or with one press on Retry where the app gives up: it says which. */
async function arrives(text) {
  let pressed = false
  await until(`"${text}" arrives`, 120_000, async () => {
    const row = await own(text)
    if (row && !row.waiting) return true
    if (row?.says && !pressed) {
      pressed = true
      note(`the app said "${row.says}"`)
      await desktop.retry(row.row)
    }
    return undefined
  })
  note(pressed ? 'it arrived after Jo pressed Retry' : 'it arrived without Jo doing anything')
}
/** Waits, without missing the moment, until something passed Jo's way. */
const passes = (what, seen) => until(what, 60_000, () => seen() || undefined, 5)

/** How long the app ever takes to answer while `act` goes on: whatever keeps its window busy keeps this waiting. */
async function slowest(act) {
  let going = true, worst = 0
  const asking = (async () => {
    while (going) {
      const start = performance.now()
      await desktop.js('1')
      worst = Math.max(worst, performance.now() - start)
      await sleep(20)
    }
  })()
  asking.catch(() => {})
  try {
    await act()
  } finally {
    going = false
  }
  await asking
  return Math.round(worst)
}
/** How long from the press on a channel until this message of it is there, measured in the window itself. */
const opens = (channel, messageId) => desktop.js(`new Promise((done, fail) => {
  const button = [...document.querySelectorAll('.groups-tree section[aria-label=${JSON.stringify(GROUP)}] button')].find((x) => x.getAttribute('aria-label') === 'Open #${channel}')
  if (!button) return fail(new Error('#${channel} is not listed'))
  const start = performance.now()
  const look = () => {
    if (document.querySelector('article[data-message-id="${messageId}"]')) done(Math.round(performance.now() - start))
    else if (performance.now() - start > 10_000) fail(new Error('#${channel} did not open'))
    else setTimeout(look, 5)
  }
  button.click()
  look()
})`)
const shownFiles = (messageId) => desktop.js(`document.querySelectorAll('article[data-message-id="${messageId}"] .group-file').length`)
/** The app draws a long list in portions. This presses its button until every file shows, and says how long each press kept the window. */
async function showAll(messageId) {
  const button = `document.querySelector('article[data-message-id="${messageId}"] .group-files > button.settings-btn')`
  const presses = []
  // The channel can be drawn once more right after it opened.
  await until('files show', 10_000, async () => (await shownFiles(messageId)) || undefined)
  for (let shown = await shownFiles(messageId); await desktop.js(`!!${button}?.checkVisibility()`); ) {
    // Until the frame after it is drawn: what React does, and the layout.
    presses.push(await desktop.js(`new Promise((done) => { const start = performance.now(); ${button}.click(); requestAnimationFrame(() => setTimeout(() => done(Math.round(performance.now() - start)))) })`))
    shown = await until('more files show', 10_000, async () => ((now) => (now > shown ? now : undefined))(await shownFiles(messageId)))
  }
  return presses
}
/** The app says that it has no connection: while it shows the channel, or because it could not read it again. */
const cutOff = async () => (await desktop.reconnecting()) || desktop.js(`[...document.querySelectorAll('.group-history-actions [role="alert"]')].some((x) => x.checkVisibility() && x.textContent.startsWith('Could not reach'))`)

/** What the app would have saved from now on: its name, size and hash. The app itself goes on as always. */
const catchSaves = () => desktop.js(`void (() => {
  if (window.saves) return
  window.saves = []
  const blobs = new Map(), make = URL.createObjectURL.bind(URL), click = HTMLAnchorElement.prototype.click
  URL.createObjectURL = (blob) => { const url = make(blob); blobs.set(url, blob); return url }
  HTMLAnchorElement.prototype.click = function () {
    const blob = this.download && blobs.get(this.href)
    if (!blob) return click.call(this)
    const save = { name: this.download, size: blob.size }
    window.saves.push(save)
    void blob.arrayBuffer().then((bytes) => crypto.subtle.digest('SHA-256', bytes)).then((hash) => { save.sha256 = [...new Uint8Array(hash)].map((x) => x.toString(16).padStart(2, '0')).join('') })
  }
})()`)

try {
  let members
  await check('the server, the Group and three people are there, and the app is open', async () => {
    await keyring.start().catch((error) => must(false, 'without a keyring the app takes no file, and there is none: ' + error.message))
    desktop = new Desktop({ home: place('jo'), log: log('app'), keyring })
    await server.prepare()
    await way.start()
    const joFolder = await desktop.makeProfile()
    const keys = { mina: await server.keygen('mina.key'), jo: await server.keygen('jo.key'), sam: await server.keygen('sam.key') }
    const { group } = await server.makeGroup({ name: GROUP, owner: 'Mina', ownerKey: 'mina.key', member: 'Jo', memberPublicKey: keys.jo })
    way.group = group
    await server.cli(server.data, 'mina.key', group, 'apply', await server.cli('op'), '2', 'member', 'Sam', keys.sam)
    for (const [who, to, port] of [['mina', place('mina')], ['jo', joFolder, way.port], ['sam', place('sam')]]) server.provision(to, { profileId: id(), groups: [group], keys: { [group]: who + '.key' }, port })
    await server.start()
    // Mina's client first: with her first list it signs that this Group is kept by this one server.
    mina = await person('mina')
    const { methods } = await mina.ask('groups.features')
    skipped = NEEDED.filter((op) => !methods.includes(op))
    if (skipped.length) return
    for (const name of ['scans', 'orders', 'notes']) {
      const info = await mina.ask('groups.info')
      members = Object.fromEntries(info.members.map((m) => [m.name, m.memberId]))
      await mina.ask('groups.channels.create', { opId: id(), expectedRevision: info.revision, name, memberIds: Object.values(members), botIds: [] })
    }
    await mina.device.stop()
    ;[mina, sam] = await Promise.all(['mina', 'sam'].map((name) => person(name)))
    await desktop.start()
    await desktop.enter()
    // Without it every step below would fail for this alone.
    await until(`the app lists ${GROUP}`, 30_000, async () => ((await desktop.has('Expand ' + GROUP)) || (await desktop.has('Collapse ' + GROUP))) || undefined)
  }, { stops: true })

  if (skipped.length) {
    results.length = 0
    await check('a picture pasted where the server takes no files is refused with the reason, and the words stay', async () => {
      await desktop.start()
      await desktop.enter()
      await desktop.openChannel(GROUP, 'general')
      await desktop.click('Message #general')
      await desktop.send('Input.insertText', { text: 'The new sign' })
      // The first answer of the server can still be on its way: until then the app says that it is checking.
      const says = await until('the app says why', 30_000, async () => {
        await pastePicture()
        await sleep(500)
        return (await desktop.js(`[...document.querySelectorAll('.ui-toast-text')].map((x) => x.textContent).find((x) => /can’t (take|send)/.test(x))`)) || undefined
      })
      note(`the app says "${says}"`)
      must(!(await canAttach()), 'Attach is offered')
      must((await desktop.js(`document.querySelector('.group-input-area textarea').value`)) === 'The new sign', 'the words are gone')
      must(!(await desktop.js(`!!document.querySelector('.group-input-area [data-attachment-id]')`)), 'the picture is in the box')
      await picture('files-0-refused')
    })
    console.log('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!')
    console.log(`SKIPPED: ONLY THE REFUSAL OF A PICTURE WAS CHECKED. This Groups client and server do not offer ${skipped.join(', ')}.`)
    console.log('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!')
  } else {
    const { look, looks, wheel, pageBack, readBack, rest, at } = reading(desktop)
    let before, after, list, small

    await check(`a list of one file more than fits (${MOST + 1}) is refused, and nothing of it shows`, async () => {
      ;({ messageId: small } = await say(mina, 'notes', 'The spare keys are behind the counter.'))
      before = await chatter(AROUND, 'Before the scans, note')
      await desktop.openChannel(GROUP, 'notes')
      await desktop.openChannel(GROUP, 'scans')
      await looks('the latest messages show', 20_000, ({ ids }) => ids.at(-1) === before.at(-1))
      const start = Date.now()
      const uploads = []
      const channelId = mina.channels.scans
      for (let n = 0; n < DIFFERENT; n += 50)
        uploads.push(...(await Promise.all(Array.from({ length: Math.min(50, DIFFERENT - n) }, async (_, i) => {
          const { name, bytes } = tiny(n + i)
          const { uploadId } = await mina.ask('groups.files.begin', { channelId, name, type: TYPE, size: '1', sha256: sha256(bytes) })
          const { complete } = await mina.device.request('groups.files.part', { uploadId, offset: '0', data: bytes.toString('base64') })
          must(complete, `the upload of ${name} is not complete`)
          return uploadId
        }))))
      note(`${DIFFERENT} files were uploaded in ${((Date.now() - start) / 1000).toFixed(1)} s; a record of ${MOST} has ${recordSize(MOST)} of ${RECORD - ENVELOPE} bytes`)
      list = (count) => Array.from({ length: count }, (_, i) => uploads[i % uploads.length])
      const { head } = await mina.ask('groups.open', { channelId })
      const got = await refusal(say(mina, 'scans', 'Too many scans', { files: list(MOST + 1) }))
      must(got === 'limit', 'Mina gets ' + got)
      const now = await mina.ask('groups.open', { channelId })
      must(now.head === head && !now.messages.some((m) => m.text === 'Too many scans'), `the channel went from ${head} to ${now.head}`)
      await sleep(1000)
      same((await look()).ids.slice(-1), before.slice(-1))
    })

    let big
    await check(`a message of ${MOST} files shows, and the app answers within a second while it does`, async () => {
      const worst = await slowest(async () => {
        ;({ messageId: big } = await say(mina, 'scans', 'All the scans of this year', { files: list(MOST) }))
        await until('the app shows the message', 60_000, async () => (await shownFiles(big)) || undefined)
        await sleep(500)
      })
      await picture('files-1-large-list')
      note(`while the list came, the longest the app took to answer was ${worst} ms`)
      const leaves = await opens('notes', small)
      let back
      const again = await slowest(async () => (back = await opens('scans', big)))
      note(`from there a small channel opened in ${leaves} ms, and the long list again in ${back} ms, with ${again} ms as the longest answer`)
      must(worst < PROMPT_MS, `the app took ${worst} ms to answer while the list came`)
      const first = await until('files show', 10_000, async () => (await shownFiles(big)) || undefined)
      let presses
      const whole = await slowest(async () => (presses = await showAll(big)))
      note(`${first} files show at first, and all ${await shownFiles(big)} after ${presses.length} presses (${presses.join(', ')} ms), with ${whole} ms as the longest answer`)
      must((await shownFiles(big)) === MOST, `${await shownFiles(big)} files show, not ${MOST}`)
      must(whole < PROMPT_MS, `the app took ${whole} ms to answer while it showed the whole list`)
      must(leaves < PROMPT_MS, `a small channel took ${leaves} ms to open from the long list`)
      must(again < PROMPT_MS, `the app took ${again} ms to answer while the long list opened again`)
    })

    await check('scrolling up goes past the long list to the first message, and the place holds as it arrives', async () => {
      must(big, 'there is no long list')
      after = await chatter(AROUND, 'After the scans, note')
      // Loaded anew, the window has only the newest messages.
      await desktop.send('Page.reload')
      await sleep(1500)
      await desktop.enterAgain()
      await desktop.openChannel(GROUP, 'scans')
      let now = await looks('the latest messages show, and older ones are offered', 20_000, ({ ids, line }) => ids.at(-1) === after.at(-1) && !!line)
      must(!now.ids.includes(big), 'the long list is there already, so that it can not arrive')
      // It does not fit a page with others, so it comes alone, above the message right after it.
      while (now.ids[0] !== after[0]) now = await pageBack(now)
      await rest()
      let held
      const worst = await slowest(async () => {
        way.hold()
        try {
          const { top } = await look()
          must(top > 250, `the messages scroll by ${top} pixels only`)
          await wheel(150 - top)
          await looks('the page is on its way', 5000, ({ line, ids }) => line.startsWith('Loading') && ids[0] === after[0])
          await rest()
          held = await at()
        } finally {
          way.letThrough()
        }
        await looks('the long list arrives', 30_000, ({ ids }) => ids[0] === big)
        await rest()
      })
      const now2 = await at(held.id)
      must(now2.scrolled > held.scrolled + 1000, `the list took no room above: scrolled ${held.scrolled}, then ${now2.scrolled}`)
      must(Math.abs(now2.top - held.top) <= 1, `the message being read moved from ${held.top} to ${now2.top}`)
      note(`the list took ${Math.round(now2.scrolled - held.scrolled)} pixels above, the message being read moved by ${(now2.top - held.top).toFixed(1)}, and the longest answer took ${worst} ms`)
      same((await readBack(before[0])).ids, [...before, big, ...after])
      must((await shownFiles(big)) > 0, 'the long list shows no file')
      must(worst < PROMPT_MS, `the app took ${worst} ms to answer while the long list arrived`)
    })

    const oven = randomBytes(LARGE)
    const PLAN = 'The plan of the new oven'
    let plan
    await check('an upload that is cut in the middle goes on where it stopped, and the message arrives once and whole', async () => {
      await desktop.openChannel(GROUP, 'orders')
      await attach('oven.bin', oven)
      const parts = () => way.files.filter((file) => file.kind === 'file.part')
      await desktop.write('orders', PLAN)
      const half = LARGE / CHUNK / 3
      await passes('a third of the file is sent', () => parts().length >= half)
      way.leave()
      const sent = parts().length, last = parts().at(-1).offset, from = way.files.length
      must(sent < LARGE / CHUNK - 10, `${sent} of ${LARGE / CHUNK} pieces were sent before the cut, so it was not in the middle`)
      await until('the app says that it is not connected', 30_000, async () => (await cutOff()) || undefined)
      must((await own(PLAN))?.waiting, 'the message does not wait')
      must(!(await withText(PLAN)).length, 'the message is there without its file')
      await picture('files-2-waiting')
      way.reach()
      await arrives(PLAN)
      await picture('files-3-arrived')
      const later = way.files.slice(from)
      const begun = later.find((file) => file.kind === 'file.begin' && file.stored !== undefined)
      const first = later.find((file) => file.kind === 'file.part')
      must(begun && first, 'the file was not begun again')
      must(begun.stored === last || begun.stored === last + CHUNK, `the server had ${begun.stored} bytes, and the last piece before the cut was at ${last}`)
      must(first.offset === begun.stored, `the upload went on from ${first.offset}, though the server had ${begun.stored}`)
      note(`cut after ${sent} of ${LARGE / CHUNK} pieces; the upload went on from byte ${first.offset} of ${LARGE}`)
      const [message, more] = await withText(PLAN)
      must(message && !more, 'Mina does not have the message exactly once')
      must(message.files?.length === 1 && message.files[0].name === 'oven.bin' && message.files[0].size === String(LARGE) && message.files[0].sha256 === sha256(oven), 'Mina is told ' + JSON.stringify(message.files))
      const hash = createHash('sha256')
      for (let offset = 0, left = true; left; ) {
        const piece = await mina.ask('groups.files.read', { channelId: mina.channels.orders, messageId: message.messageId, index: 0, offset: String(offset) })
        const bytes = Buffer.from(piece.data, 'base64')
        hash.update(bytes)
        offset += bytes.length
        left = piece.more
      }
      must(hash.digest('hex') === sha256(oven), 'the bytes Mina reads are others')
      plan = message.messageId
    })

    await check('a message whose answer is lost is there exactly once', async () => {
      const text = 'The prices from Monday on'
      await desktop.openChannel(GROUP, 'orders')
      await attach('prices.txt', Buffer.from('Bread 3.20\nRolls 0.60\n'))
      way.lose('answer', way.group)
      await desktop.write('orders', text)
      await passes('the answer is lost', () => way.of(text).some((send) => send.lost === 'answer'))
      way.leave()
      way.mend()
      must((await withText(text)).length === 1, 'the server did not take the message, so no answer to it was lost')
      must((await own(text))?.waiting, 'the app takes the message for sent, though no answer came')
      // Long enough for a try that can not get through.
      await until('the app says that it is not connected', 30_000, async () => (await cutOff()) || undefined)
      way.reach()
      await arrives(text)
      await sleep(1500)
      must((await withText(text)).length === 1, 'Mina has the message more than once')
      must((await own(text)) && !(await own(text)).waiting, 'the app does not show the message once, as sent')
      note(`the app sent it ${way.of(text).length} times under the same ID: ${new Set(way.of(text).map((send) => send.id)).size === 1}`)
      must(new Set(way.of(text).map((send) => send.id)).size === 1, 'it was sent under more than one ID')
    })

    await check('a download that is cut saves nothing, and a second one saves the whole file', async () => {
      must(plan, 'there is no large file to download')
      await desktop.openChannel(GROUP, 'orders')
      await catchSaves()
      const inside = `article[data-message-id="${plan}"]`
      const saves = () => desktop.js('window.saves')
      await desktop.js(`document.querySelector('${inside}').scrollIntoView({ block: 'center' })`)
      const from = way.files.length
      const reads = () => way.files.slice(from).filter((file) => file.kind === 'file.read').length
      await desktop.click('Download oven.bin', 20_000, inside)
      await passes('a third of the file is read', () => reads() >= LARGE / CHUNK / 3)
      way.leave()
      const read = reads()
      must(read < LARGE / CHUNK - 10, `${read} of ${LARGE / CHUNK} pieces were read before the cut, so it was not in the middle`)
      await until('the app says that the download failed', 60_000, async () => (await desktop.js(`document.querySelector('${inside} .group-file [role="alert"]')?.innerText ?? ''`)).startsWith('Couldn’t download it') || undefined)
      must(!(await saves()).length, 'the app saved a file of ' + (await saves())[0]?.size + ' bytes')
      way.reach()
      await until('the app is connected again', 60_000, async () => !(await cutOff()) || undefined)
      await desktop.click('Download oven.bin', 20_000, inside)
      const save = await until('the file is saved', 60_000, async () => (await saves()).find((one) => one.sha256))
      must((await saves()).length === 1 && save.name === 'oven.bin' && save.size === LARGE && save.sha256 === sha256(oven), 'the app saved ' + JSON.stringify(await saves()))
      note(`cut after ${read} of ${LARGE / CHUNK} pieces`)
    })

    await check('a pasted picture shows, can be taken out, and arrives, also in a narrow window', async () => {
      const text = 'The new sign'
      const box = '.group-input-area .composer-attachments'
      const preview = () => until('the picture shows in the box', 20_000, async () => (await desktop.js(`(document.querySelector('${box} [data-attachment-id] img')?.naturalWidth ?? 0) > 0 && !document.querySelector('${box}').innerText.includes('Adding')`)) || undefined)
      await desktop.openChannel(GROUP, 'notes')
      await until('Attach can be pressed', 20_000, async () => (await canAttach()) || undefined)
      await narrow(true)
      try {
        await until('Attach can be pressed in the narrow window', 10_000, async () => (await canAttach()) || undefined)
        await pastePicture()
        await preview()
        await picture('files-5-pasted')
        await desktop.js(`[...document.querySelectorAll('${box} button')].find((x) => x.getAttribute('aria-label')?.startsWith('Remove ')).click()`)
        await until('the picture is out of the box', 5000, async () => (await desktop.js(`!document.querySelector('${box} [data-attachment-id]')`)) || undefined)
        await pastePicture()
        await preview()
        await desktop.write('notes', text)
        await arrives(text)
      } finally {
        await narrow(false)
      }
      const { messages } = await mina.ask('groups.open', { channelId: mina.channels.notes })
      const got = messages.filter((message) => message.text === text)
      must(got.length === 1 && got[0].files?.length === 1 && got[0].files[0].type.startsWith('image/'), 'Mina is told ' + JSON.stringify(got.map((message) => message.files)))
      await until('the picture shows in the message', 20_000, async () => (await desktop.js(`(document.querySelector('article[data-message-id="${got[0].messageId}"] .group-files img')?.naturalWidth ?? 0) > 0`)) || undefined)
      await picture('files-6-picture-arrived')
    })

    await check('a message that waits while Jo is taken out never arrives, the app says so, and Jo reads no file there', async () => {
      const text = 'The key of the safe'
      must(plan, 'there is no file that Jo could read before')
      const joGroup = (await desktop.request('groups.list', {})).groups.find((g) => g.name === GROUP).groupId
      const asked = (method, input = {}) => desktop.js(`window.mousse.platformRequest.request(${JSON.stringify(method)}, ${JSON.stringify({ groupId: joGroup, channelId: mina.channels.orders, ...input })}).then(() => 'answered', (error) => error.code)`)
      const file = () => asked('groups.files.read', { messageId: plan, index: 0, offset: '0' })
      await desktop.openChannel(GROUP, 'orders')
      const could = await file()
      must(could === 'answered', 'Jo could not read the file before either: ' + could)
      await attach('safe.txt', Buffer.from('Left, right, left.\n'))
      // Its upload is asked for and not answered, so it can not have been sent when the connection goes.
      const from = way.files.length
      way.hold({ files: true })
      await desktop.write('orders', text)
      await passes('the upload is asked for', () => way.files.length > from)
      way.leave()
      must((await own(text))?.waiting && !way.of(text).length, 'the message does not wait')
      const { revision } = await mina.ask('groups.info')
      await mina.ask('groups.channels.update', { opId: id(), expectedRevision: revision, channelId: mina.channels.orders, name: 'orders', memberIds: [members.Mina, members.Sam], botIds: [] })
      way.reach()
      const unsent = `[...document.querySelectorAll('.groups-tree button[aria-haspopup="dialog"]')].find((x) => x.innerText.includes('Unsent messages'))`
      await until('the app says that a message is unsent', 90_000, async () => (await desktop.js(`!!${unsent}`)) || undefined)
      must(!(await desktop.has('Open #orders')), 'the channel is still listed')
      await desktop.js(`${unsent}.click()`)
      await until('it names the message', 5000, async () => (await desktop.js(`document.querySelector('[role="dialog"] .group-unsent')?.innerText ?? ''`)).includes(text) || undefined)
      await picture('files-4-refused')
      // Longer than the longest pause between two tries.
      const tries = way.files.length
      await sleep(10_000)
      must(way.files.length === tries && !way.of(text).length, `the app tried again: ${way.files.length - tries} requests for its file, ${way.of(text).length} for the message`)
      must(!(await withText(text)).length, 'the message arrived')
      const [open, bytes] = [await asked('groups.open'), await file()]
      must(open === 'access_denied' && bytes === 'access_denied', `Jo gets ${open} and ${bytes}`)
    })
  }
} catch (error) {
  console.log('stopped:', error.message)
  if (!results.some((r) => !r.passed)) results.push({ name: 'the run', passed: false, why: error.message })
} finally {
  for (const [what, end] of [['a client', () => mina?.device.stop()], ['a client', () => sam?.device.stop()], ['the app', () => desktop?.stop()], ['the keyring', () => keyring.stop()], ['the way', () => way.stop()], ['the server', () => server.stop()]])
    await Promise.resolve().then(end).catch((error) => {
      console.log(`${what} did not end:`, error.message)
      // The relay met something it does not know: what it noted is not sure.
      if (what === 'the way') results.push({ name: 'the relay understood everything', passed: false, why: error.message })
    })
  writeFileSync(join(out, 'files-log.txt'), said)
  writeFileSync(join(out, 'files-results.json'), JSON.stringify(skipped?.length ? { skipped, results } : results, null, 2))
  rmSync(folder, { recursive: true, force: true })
}
const failed = results.filter((r) => !r.passed)
const took = `in ${Math.round((Date.now() - began) / 1000)} s`
console.log(failed.length ? `${failed.length} of ${results.length} failed, ${took}` : skipped?.length ? 'SKIPPED: only the refusal of a picture was checked' : `all ${results.length} passed, ${took}`)
process.exit(failed.length ? 1 : 0)
