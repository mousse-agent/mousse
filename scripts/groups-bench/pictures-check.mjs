// The pictures of people in a Group, on the real programs together: the built desktop app with its networking helper and
// its Groups client, a private Spaces server, and the Plus stand-in for the picture of a Mousse ID. The app is Jo. Mina,
// who owns the Group, is a native client: what she reads is what everybody else gets.
//
//   node scripts/groups-bench/pictures-check.mjs --server <mousse-spaces> --helper <debug mousse-helper> --out <folder>
//
// Linux, no display. All people, words, pictures and keys are made up. The pictures it takes are of the app itself.
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Desktop } from './desktop.mjs'
import { NativeDevice } from './device.mjs'
import { Keyring } from './keyring.mjs'
import { Failed, sleep, until } from './lib.mjs'
import { Plus } from './plus.mjs'
import { Server } from './server.mjs'

const { values: option } = parseArgs({ options: { server: { type: 'string' }, helper: { type: 'string' }, out: { type: 'string' } } })
if (!option.server || !option.helper || !option.out) throw new Error('--server, --helper and --out are needed')
const root = resolve(import.meta.dirname, '../..')
const client = join(root, 'native/spaces-client/target/package/mousse-spaces-client')
const out = resolve(option.out)
mkdirSync(out, { recursive: true })
const folder = mkdtempSync(join(tmpdir(), 'pictures-'))
const place = (name) => join(folder, name)
const id = () => randomBytes(16).toString('hex')
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
let said = ''
const log = (who) => (text) => (said += String(text).replace(/^(?=.)/gm, `[${who}] `))
const GROUP = 'Harbour Bakery'
const NEEDED = ['groups.picture.set', 'groups.picture.read']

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
    await picture('pictures-failed-' + results.length).catch(() => {})
    if (stops) throw error
  }
}
const must = (ok, why) => {
  if (!ok) throw new Failed(why)
}

const server = new Server({ binary: resolve(option.server), folder: place('server'), log: log('server') })
const plus = new Plus({ people: ['Mina', 'Jo'] })
mkdirSync(place('k'), { mode: 0o700 })
const keyring = new Keyring({ home: place('k'), log: log('keyring') })
let desktop, mina
const picture = (name) => desktop.picture(join(out, name + '.png'))

/** A square picture, drawn and packed by the app's own browser: a colour with a lighter middle. */
const drawn = async (colour, type = 'image/webp', width = 256, height = 256) =>
  Buffer.from((await desktop.js(`(() => {
    const canvas = Object.assign(document.createElement('canvas'), { width: ${width}, height: ${height} })
    const on = canvas.getContext('2d')
    on.fillStyle = '${colour}'
    on.fillRect(0, 0, ${width}, ${height})
    on.fillStyle = 'rgb(255 255 255 / 60%)'
    on.arc(${width} / 2, ${height} / 2, ${Math.min(width, height)} / 4, 0, 7)
    on.fill()
    return canvas.toDataURL('${type}', 0.8)
  })()`)).split(',')[1], 'base64')
/** What the face of a message shows: the SHA-256 of its picture once that is drawn, or its letter. */
async function face(messageId) {
  const shown = await desktop.js(`(() => {
    const avatar = document.querySelector('article[data-message-id="${messageId}"] .group-row-side .chat-avatar')
    const image = avatar?.querySelector('img')
    return image ? (image.complete && image.naturalWidth ? image.src : null) : avatar?.innerText ?? null
  })()`)
  return shown?.startsWith('data:image/webp;base64,') ? sha256(Buffer.from(shown.split(',')[1], 'base64')) : shown
}
const shows = (messageId, wanted, ms = 20_000) => until(`the app shows ${wanted}`, ms, async () => (await face(messageId)) === wanted || undefined)
const openDetails = async (messageId) => {
  await desktop.js(`document.querySelector('article[data-message-id="${messageId}"] .group-row-side button').click()`)
  await until('the details are open', 5000, async () => (await desktop.js(`!!document.querySelector('.group-person-picture')`)) || undefined)
}
const actions = () => desktop.js(`[...document.querySelectorAll('.group-person-picture .settings-btn')].map((b) => b.innerText)`)

try {
  let groupId, channelId, JO, MINA, minas, jos
  const ask = (op, input = {}) => mina.request(op, { groupId, ...input })
  const row = async (memberId) => (await ask('groups.info')).members.find((m) => m.memberId === memberId)
  /** Mina reads that this person has the picture with these bytes, and gets it from the server. */
  async function minaSees(memberId, wanted, ms = 40_000) {
    const now = await until(`Mina reads the picture ${wanted}`, ms, async () => {
      const { picture = 'none' } = await row(memberId)
      return picture === wanted ? picture : undefined
    }).catch(async () => must(false, `Mina reads ${JSON.stringify(await row(memberId))}, not ${wanted}`))
    if (now === 'none') return
    const { data } = await ask('groups.picture.read', { memberId, picture: now })
    must(sha256(Buffer.from(data, 'base64')) === now, 'the bytes are others')
    return Buffer.from(data, 'base64')
  }

  await check('the server, the Group and the app are there', async () => {
    await keyring.start()
    // The app is a copy, whose helper asks the Plus stand-in alone.
    desktop = new Desktop({ home: place('jo'), log: log('app'), keyring, managed: { helper: resolve(option.helper), client } })
    await server.prepare()
    await plus.start(server)
    desktop.usePlus(plus.url)
    const joFolder = await desktop.makeProfile()
    const keys = { mina: await server.keygen('mina.key'), jo: await server.keygen('jo.key') }
    const { group } = await server.makeGroup({ name: GROUP, owner: 'Mina', ownerKey: 'mina.key', member: 'Jo', memberPublicKey: keys.jo })
    for (const [who, to] of [['mina', place('mina')], ['jo', joFolder]]) server.provision(to, { profileId: id(), groups: [group], keys: { [group]: who + '.key' } })
    await server.start()
    mina = new NativeDevice({ binary: client, folder: place('mina') })
    ;({ groupId } = await mina.group(GROUP))
    const { capabilities } = await mina.ready
    must(NEEDED.every((op) => capabilities.includes(op)), 'this Groups client does not know ' + NEEDED.join(', '))
    const { members } = await ask('groups.info')
    ;[MINA, JO] = ['Mina', 'Jo'].map((name) => members.find((m) => m.name === name).memberId)
    channelId = (await mina.group(GROUP)).channels[0].channelId
    minas = (await ask('groups.send', { channelId, clientMessageId: id(), text: 'The ovens are warm. Who opens tomorrow?', mentions: [] })).messageId
    await desktop.start()
    await desktop.enter()
    await desktop.openChannel(GROUP, 'general')
    await desktop.write('general', 'I do, at six.')
    jos = (await until('Mina has it', 20_000, async () => (await ask('groups.open', { channelId })).messages.find((m) => m.text === 'I do, at six.'))).messageId
  }, { stops: true })

  await check('without a picture both have their letter, and a member without a Mousse ID can add one', async () => {
    await shows(minas, 'M')
    await shows(jos, 'J')
    await openDetails(jos)
    await until('a picture can be added', 10_000, async () => (await actions()).join() === 'Add a picture for this Group' || undefined)
    await desktop.press('Escape', 27)
    await picture('pictures-1-letters')
  })

  const [first, second, hers] = await Promise.all(['#c2410c', '#0f766e', '#7c3aed'].map((colour) => drawn(colour)))
  await check('Jo signs in, and has the picture of the Mousse ID in the Group without pressing anything', async () => {
    plus.notChosen = plus.keepPicture(await drawn('#c4b5fd'))
    plus.choosePicture('Jo', first)
    // The networking helper is off until somebody needs it, and takes a moment to start.
    await desktop.request('netEngine.enable')
    await until('the sign-in begins', 20_000, () => desktop.request('netEngine.plus.signIn').then(() => true, () => undefined))
    plus.approve({ person: 'Jo', device: 'desktop app', code: await desktop.signInCode() })
    must((await minaSees(JO, sha256(first), 60_000)).equals(first), 'the bytes are not those of the Mousse ID')
    await shows(jos, sha256(first))
    must(!(await row(JO)).follows, 'Mina is told whose picture Jo follows')
    await picture('pictures-2-mousse-id')
  }, { stops: true })

  await check('a picture that Mina puts there shows in the app', async () => {
    const { revision } = await ask('groups.info')
    await ask('groups.picture.set', { opId: id(), expectedRevision: revision, picture: { data: hers.toString('base64') } })
    await shows(minas, sha256(hers))
    await picture('pictures-3-both')
  })

  await check('Jo chooses another picture for this Group: its middle square is there, and stays when the Mousse ID changes', async () => {
    writeFileSync(place('wide.png'), await drawn('#1d4ed8', 'image/png', 900, 400))
    await openDetails(jos)
    must((await actions()).join() === 'Another picture for this Group', 'the details offer ' + (await actions()))
    const { result } = await desktop.send('Runtime.evaluate', { expression: `document.querySelector('.group-person-picture input[type=file]')` })
    await desktop.send('DOM.setFileInputFiles', { files: [place('wide.png')], objectId: result.objectId })
    await until('the way back is offered', 10_000, async () => (await actions()).join() === 'Another picture for this Group,Back to my main picture' || undefined)
    await picture('pictures-4-another')
    const chosen = await until('Mina reads another picture', 20_000, async () => (({ picture }) => (picture !== sha256(first) ? picture : undefined))(await row(JO)))
    const bytes = await minaSees(JO, chosen)
    must(bytes.length <= 100 * 1024 && bytes.subarray(8, 12).toString() === 'WEBP', 'it is no small WebP')
    await shows(jos, chosen)
    await desktop.press('Escape', 27)
    plus.choosePicture('Jo', second)
    await desktop.request('netEngine.plus.refresh', {})
    await until('the app knows the new one', 20_000, async () => (await desktop.request('netEngine.status', {})).plus.profile.avatarUrl.includes(sha256(second)) || undefined)
    await sleep(6000)
    must((await row(JO)).picture === chosen, 'the picture chosen for this Group is gone')
  })

  await check('Back to my main picture gives the one the Mousse ID has now, and that one is followed again', async () => {
    await openDetails(jos)
    await desktop.click('Back to my main picture', 10_000, '.group-person-picture')
    await minaSees(JO, sha256(second))
    await shows(jos, sha256(second))
    must((await actions()).join() === 'Another picture for this Group', 'the details offer ' + (await actions()))
    await desktop.press('Escape', 27)
    plus.choosePicture('Jo', first)
    await desktop.request('netEngine.plus.refresh', {})
    await minaSees(JO, sha256(first))
    await shows(jos, sha256(first))
  })

  await check('after a restart the faces are there with the messages, and no letter was seen first', async () => {
    await sleep(1500)
    await desktop.stop()
    await desktop.start()
    // Every face that is ever on the page, from the first one on.
    await desktop.js(`void (window.faces = new Set(), new MutationObserver(() => {
      for (const avatar of document.querySelectorAll('.group-row-side .chat-avatar')) window.faces.add(avatar.querySelector('img') ? 'picture' : avatar.innerText)
    }).observe(document.body, { childList: true, subtree: true }))`)
    await desktop.enterAgain()
    await desktop.openChannel(GROUP, 'general')
    await shows(minas, sha256(hers))
    await shows(jos, sha256(first))
    const seen = await desktop.js(`[...window.faces]`)
    must(seen.join() === 'picture', 'on the page were ' + JSON.stringify(seen))
    await picture('pictures-5-again')
  })

  await check('who takes their picture away has the letter again', async () => {
    const { revision } = await ask('groups.info')
    await ask('groups.picture.set', { opId: id(), expectedRevision: revision, picture: null })
    await shows(minas, 'M')
  })
} catch (error) {
  console.log('stopped:', error.message)
  if (!results.some((r) => !r.passed)) results.push({ name: 'the run', passed: false, why: error.message })
} finally {
  for (const [what, end] of [['a client', () => mina?.stop()], ['the app', () => desktop?.stop()], ['the keyring', () => keyring.stop()], ['the Plus stand-in', () => plus.stop()], ['the server', () => server.stop()]])
    await Promise.resolve(end()).catch((error) => console.log(`${what} did not end:`, error.message))
  writeFileSync(join(out, 'pictures-log.txt'), said)
  writeFileSync(join(out, 'pictures-results.json'), JSON.stringify(results, null, 2))
  rmSync(folder, { recursive: true, force: true })
}
const failed = results.filter((r) => !r.passed)
console.log(failed.length ? `${failed.length} of ${results.length} failed` : `all ${results.length} passed`)
process.exit(failed.length ? 1 : 0)
