// What people put into a Group channel, on the real programs together: reactions, files, replies, changes and chosen
// answers. The built desktop app is Jo, an ordinary member, so that losing access can be seen in a window. Mina, who owns
// the Group, and Sam, who is not in the channel, are native clients. One private Spaces server, no keeper.
//
//   node scripts/groups-bench/content-check.mjs --server <mousse-spaces> --out <folder>
//
// Linux, no display. All people, words, pictures and keys are made up. The pictures it takes are of the app itself.
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { crc32, deflateSync } from 'node:zlib'
import { Desktop } from './desktop.mjs'
import { NativeDevice } from './device.mjs'
import { keyringHere } from './keyring.mjs'
import { Failed, sleep, until } from './lib.mjs'
import { Server } from './server.mjs'

const { values: option } = parseArgs({ options: { server: { type: 'string' }, out: { type: 'string' } } })
if (!option.server || !option.out) throw new Error('--server and --out are needed')
const root = resolve(import.meta.dirname, '../..')
const client = join(root, 'native/spaces-client/target/package/mousse-spaces-client')
const out = resolve(option.out)
mkdirSync(out, { recursive: true })
const folder = mkdtempSync(join(tmpdir(), 'content-'))
const place = (name) => join(folder, name)
const id = () => randomBytes(16).toString('hex')
let said = ''
const log = (who) => (text) => (said += String(text).replace(/^(?=.)/gm, `[${who}] `))
const REACTIONS = ['groups.messages.get', 'groups.react']
const FILES = ['groups.files.begin', 'groups.files.part', 'groups.files.read']
const GROUP = 'Harbour Bakery'

/** A poster in two colours, so that it can be told in a picture of the app. */
function poster(width = 320, height = 200) {
  const rows = Buffer.concat(Array.from({ length: height }, (_, y) => Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: width }, (_, x) => Buffer.from(y > height / 2 ? [214, 120 + ((x * 80) / width | 0), 60] : [40, 90, 120 + ((x * 100) / width | 0)])))])))
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const size = Buffer.alloc(4), sum = Buffer.alloc(4)
    size.writeUInt32BE(data.length)
    sum.writeUInt32BE(crc32(body))
    return Buffer.concat([size, body, sum])
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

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
    await picture('content-failed-' + results.length).catch(() => {})
    if (stops) throw error
  }
}
const must = (ok, why) => {
  if (!ok) throw new Failed(why)
}
const refusal = (promise) => promise.then(() => 'answered', (error) => error.code ?? error.message)

const server = new Server({ binary: resolve(option.server), folder: place('server'), log: log('server') })
const keyring = keyringHere({ home: place('k'), log: log('keyring') })
let desktop, mina, sam
let noKeyring
const picture = (name) => desktop.picture(join(out, name + '.png'))
/** What Mina's client is told, as it comes. */
const told = []
const row = (messageId) => `article[data-message-id="${messageId}"]`
const badges = (messageId) => desktop.js(`[...document.querySelectorAll('${row(messageId)} .group-reaction')].map((b) => b.getAttribute('aria-label') + (b.getAttribute('aria-pressed') === 'true' ? ' mine' : ''))`)
const shows = (messageId, wanted) => until(`the app shows ${JSON.stringify(wanted)}`, 20_000, async () => (JSON.stringify(await badges(messageId)) === JSON.stringify(wanted)) || undefined)
// What takes no part in the layout (`display: contents`) has no size: a press there would land in the window's corner.
const spotOf = (selector, x = 0.5) => desktop.js(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); if (!r.width) throw new Error('no box to press'); return { x: r.x + r.width * ${x}, y: r.y + r.height / 2 } })()`)
const mouse = (type, { x, y }, clickCount = 1) => desktop.send('Input.dispatchMouseEvent', { type, x, y, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount }) })
async function doubleClick(spot) {
  await mouse('mouseMoved', spot)
  for (const count of [1, 2]) {
    await mouse('mousePressed', spot, count)
    await mouse('mouseReleased', spot, count)
  }
}
/** A double-click on a word selects it and starts no reply. The word is let go again. */
async function selectsWord(spot, text, began) {
  await doubleClick(spot)
  const word = await until('a word is selected', 5000, async () => (await desktop.js('getSelection().toString().trim()')) || undefined)
  must(text.split(/\s+/).some((one) => one.replace(/\W/g, '') === word), 'selected is ' + JSON.stringify(word))
  await sleep(400)
  must(!(await began()), 'a reply began too')
  await desktop.js('getSelection().removeAllRanges()')
  await until('the bar for selected text is gone', 5000, async () => !(await desktop.has('Reply to the selected text')) || undefined)
}

try {
  await check('the server, the Group and three people are there', async () => {
    await keyring.start().catch((error) => (noKeyring = error.message))
    desktop = new Desktop({ home: place('jo'), log: log('app'), ...(noKeyring ? {} : { keyring }) })
    await server.prepare()
    const joFolder = await desktop.makeProfile()
    const keys = { mina: await server.keygen('mina.key'), jo: await server.keygen('jo.key'), sam: await server.keygen('sam.key') }
    const { group } = await server.makeGroup({ name: GROUP, owner: 'Mina', ownerKey: 'mina.key', member: 'Jo', memberPublicKey: keys.jo })
    await server.cli(server.data, 'mina.key', group, 'apply', await server.cli('op'), '2', 'member', 'Sam', keys.sam)
    for (const [who, to] of [['mina', place('mina')], ['jo', joFolder], ['sam', place('sam')]]) server.provision(to, { profileId: id(), groups: [group], keys: { [group]: who + '.key' } })
    await server.start()
    mina = new NativeDevice({ binary: client, folder: place('mina'), onEvent: (event) => told.push(event) })
    sam = new NativeDevice({ binary: client, folder: place('sam') })
  }, { stops: true })

  const { groupId } = await mina.group(GROUP)
  const ask = (op, input = {}) => mina.request(op, { groupId, ...input })
  const { methods } = await ask('groups.features')
  // Each comes with its own version of the Groups client and the server. What they do not offer has to stay out of sight.
  const offers = (what, ops) => {
    const lacking = ops.filter((op) => !methods.includes(op))
    if (lacking.length) console.log(`skipped: the steps with ${what}, as this Groups client and server do not offer ${lacking.join(', ')}`)
    return !lacking.length
  }
  const reacts = offers('reactions', REACTIONS)
  const files = offers('files', FILES)
  {
    const info = await ask('groups.info')
    const member = (name) => info.members.find((m) => m.name === name).memberId
    const [MINA, JO] = [member('Mina'), member('Jo')]
    await ask('groups.channels.create', { opId: id(), expectedRevision: info.revision, name: 'design', memberIds: [MINA, JO], botIds: [] })
    const channelId = (await mina.group(GROUP)).channels.find((c) => c.name === 'design').channelId
    await ask('groups.watch', { channelIds: [channelId] })
    const say = (text, more = {}) => ask('groups.send', { channelId, clientMessageId: id(), text, mentions: [], ...more })
    const { messageId: question } = await say('Which poster do you like? The blue one is easier to read from the street.')
    const reactionsOf = async (messageId) => (await ask('groups.messages.get', { channelId, messageIds: [messageId] })).messages[0].reactions ?? []
    const react = (emoji, on = true) => ask('groups.react', { channelId, messageId: question, emoji, on })
    /** Mina hears that it changed, and reads it: nothing is asked before she is told. */
    async function minaSees(wanted, act) {
      told.length = 0
      await act()
      await until('Mina is told that the reactions changed', 20_000, () => told.some((e) => e.reason === 'messages' && e.messages.some((m) => m.messageId === question)) || undefined)
      // She can still be hearing of an earlier change: what she reads settles it.
      let now
      await until(`Mina reads ${JSON.stringify(wanted)}`, 10_000, async () => (now = JSON.stringify(await reactionsOf(question))) === JSON.stringify(wanted) || undefined).catch(() => must(false, `Mina reads ${now}`))
    }

    await check('the app opens the channel', async () => {
      await desktop.start()
      await desktop.enter()
      await desktop.openChannel(GROUP, 'design')
      await until('the question is there', 20_000, async () => (await desktop.transcript())?.some((m) => m.id === question) || undefined)
      await desktop.js(`void (window.sameWindow = true)`)
    }, { stops: true })

    if (reacts) await check('Mina reacts twice and takes both back, and Jo sees each without a reload', async () => {
      await react('👍')
      await shows(question, ['👍 1, Mina'])
      await picture('content-1-existing-reaction')
      await react('🎉')
      await shows(question, ['👍 1, Mina', '🎉 1, Mina'])
      await react('👍', false)
      await shows(question, ['🎉 1, Mina'])
      await react('🎉', false)
      await shows(question, [])
      must(await desktop.js('window.sameWindow === true'), 'the window was loaded again')
    })

    if (reacts) await check('Jo reacts from the picker twice and takes both back, and Mina is told of each', async () => {
      const pick = async (name, from = 'Add reaction') => {
        await mouse('mouseMoved', await spotOf(row(question) + ' .group-row-content'))
        await desktop.click(from, 10_000, row(question))
        if (name === 'React 👍') await picture('content-2-picker')
        await desktop.click(name, 10_000, row(question))
      }
      await minaSees([{ emoji: '👍', memberIds: [JO] }], () => pick('React 👍'))
      await shows(question, ['👍 1, You mine'])
      await minaSees([{ emoji: '👍', memberIds: [JO] }, { emoji: '❤️', memberIds: [JO] }], () => pick('React ❤️', 'Add another reaction'))
      await minaSees([{ emoji: '❤️', memberIds: [JO] }], () => desktop.click('👍 1, You', 10_000, row(question)))
      await minaSees([], () => desktop.click('❤️ 1, You', 10_000, row(question)))
      await shows(question, [])
    })

    if (reacts) await check('reactions are there again when the app is opened anew', async () => {
      await react('👍')
      await shows(question, ['👍 1, Mina'])
      await minaSees([{ emoji: '👍', memberIds: [MINA, JO] }], () => desktop.click('👍 1, Mina', 10_000, row(question)))
      await shows(question, ['👍 2, You and Mina mine'])
      await desktop.send('Page.reload')
      await sleep(1500)
      await desktop.enterAgain()
      await desktop.openChannel(GROUP, 'design')
      must(await desktop.js('window.sameWindow !== true'), 'the window was not loaded again')
      await shows(question, ['👍 2, You and Mina mine'])
      await picture('content-3-both-reacted')
    })

    if (!reacts || !files) await check('what is not offered is not shown', async () => {
      await mouse('mouseMoved', await spotOf(row(question) + ' .group-row-content'))
      await until('the message can be replied to', 5000, async () => (await desktop.js(`!!document.querySelector('${row(question)} [data-reply-action]')`)) || undefined)
      must(reacts || !(await desktop.js(`!!document.querySelector('${row(question)} [aria-label="Add reaction"]')`)), 'a reaction is offered')
      must(files || !(await desktop.js(`!!document.querySelector('.group-input-area input[type=file]')`)), 'files can be attached')
      await picture('content-0-not-offered')
    })

    const image = poster()
    /** Uploads through the client's own operations, a piece at a time, as an app does. */
    async function upload(bytes, name, type) {
      let { uploadId, offset } = await ask('groups.files.begin', { channelId, name, type, size: String(bytes.length), sha256: sha256(bytes) })
      while (Number(offset) < bytes.length) ({ offset } = await mina.request('groups.files.part', { uploadId, offset, data: bytes.subarray(Number(offset), Number(offset) + 131072).toString('base64') }))
      return uploadId
    }
    let shared
    if (files) await check('a picture and a file from Mina show in the app', async () => {
      ;({ messageId: shared } = await say('Here is the blue one, and the prices.', { files: [await upload(image, 'poster.png', 'image/png'), await upload(Buffer.from('Bread 3.20\nRolls 0.60\n'), 'prices.txt', 'text/plain')] }))
      await until('the picture is drawn', 25_000, async () => (await desktop.js(`(document.querySelector('${row(shared)} .group-picture img')?.naturalWidth ?? 0) === 320`)) || undefined)
      must(await desktop.js(`!!document.querySelector('${row(shared)} [aria-label="Download prices.txt"]')`), 'the file can not be downloaded')
      await picture('content-4-files')
    })
    if (files) await check('a message of files alone hides the line that stands in for them', async () => {
      const { messageId } = await say('', { files: [await upload(image, 'again.png', 'image/png')] })
      await until('the picture is drawn', 25_000, async () => (await desktop.js(`(document.querySelector('${row(messageId)} .group-picture img')?.naturalWidth ?? 0) > 0`)) || undefined)
      must(!(await desktop.js(`document.querySelector('${row(messageId)}').innerText.includes('Update Mousse')`)), 'the line shows')
    })
    if (files) await check('Jo attaches a file in the app, and Mina reads the same bytes', async () => {
      must(!noKeyring, 'the run has no keyring, without which the app takes no file: ' + noKeyring)
      const bytes = Buffer.concat([poster(200, 120), randomBytes(300_000)])
      writeFileSync(place('oven.bin'), bytes)
      const { result } = await until('files can be attached', 20_000, async () => {
        const found = await desktop.send('Runtime.evaluate', { expression: `document.querySelector('.group-input-area input[type=file]')` })
        return found.result.objectId ? found : undefined
      })
      await desktop.send('DOM.setFileInputFiles', { files: [place('oven.bin')], objectId: result.objectId })
      await until('the file is in the box', 10_000, async () => (await desktop.js(`document.querySelector('.group-input-area .composer-attachments')?.innerText.includes('oven.bin')`)) || undefined)
      await until('it is ready', 20_000, async () => (await desktop.js(`!document.querySelector('.group-input-area .composer-attachments').innerText.includes('Adding')`)) || undefined)
      await picture('content-5-attached')
      await desktop.write('design', 'The oven plan')
      const got = await until('Mina has it', 40_000, async () => (await ask('groups.open', { channelId })).messages.find((m) => m.text === 'The oven plan'))
      must(got.files?.length === 1 && got.files[0].name === 'oven.bin' && got.files[0].sha256 === sha256(bytes), 'Mina is told ' + JSON.stringify(got.files))
      const parts = []
      for (let offset = 0, more = true; more; ) {
        const piece = await ask('groups.files.read', { channelId, messageId: got.messageId, index: 0, offset: String(offset) })
        parts.push(Buffer.from(piece.data, 'base64'))
        offset += parts.at(-1).length
        more = piece.more
      }
      must(Buffer.concat(parts).equals(bytes), 'the bytes are others')
      must((await ask('groups.open', { channelId })).messages.filter((m) => m.text === 'The oven plan').length === 1, 'it is there more than once')
    })

    await check('a double-click on a word selects it, one beside the message opens its replies, and those of both people stand under it', async () => {
      const panel = '.group-replies-panel'
      const words = row(question) + ' .group-message-text'
      await desktop.js(`document.querySelector(${JSON.stringify(words)}).scrollIntoView({ block: 'center' })`)
      await selectsWord(await spotOf(words, 0.03), await desktop.js(`document.querySelector(${JSON.stringify(words)}).innerText`), () => desktop.js(`!!document.querySelector('${panel}')`))
      const said = () => desktop.js(`[...document.querySelectorAll('${panel} .group-message-text')].map((x) => x.innerText)`)
      await doubleClick(await spotOf(row(question), 0.97))
      await until('the replies are open, with the keyboard in their box', 5000, async () => (await desktop.js(`!!document.activeElement?.closest('${panel}')`)) || undefined)
      await desktop.send('Input.insertText', { text: 'The blue one' })
      await desktop.press('Enter', 13)
      const got = await until('Mina has it', 20_000, async () => (await ask('groups.open', { channelId, parentId: question })).messages.find((m) => m.text === 'The blue one'))
      must(got.parentId === question && !got.alsoInChannel, 'Mina reads ' + JSON.stringify(got))
      must(!(await ask('groups.open', { channelId })).messages.some((m) => m.text === 'The blue one'), 'the reply stands in the channel too')
      await say('Then I print it', { parentId: question })
      await until('it comes into the open replies', 20_000, async () => (await said()).includes('Then I print it') || undefined)
      await until('the message says how many there are', 5000, async () => (await desktop.js(`document.querySelector('.group-conversation ${row(question)} .group-replies-line')?.innerText.includes('2 replies')`)) || undefined)
      await picture('content-6-replies')
      await desktop.press('Escape', 27)
      await say('Tomorrow', { parentId: question })
      await until('a new one is counted once they are closed', 20_000, async () => (await desktop.js(`document.querySelector('${row(question)} .group-replies-line').innerText.includes('1 new')`)) || undefined)
    })
    await check('selected words can be read aloud or replied to, and only they are quoted', async () => {
      const words = row(question) + ' .group-message-text'
      const [from, to] = [await spotOf(words, 0.02), await spotOf(words, 0.45)]
      await mouse('mouseMoved', from)
      await mouse('mousePressed', from)
      for (const x of [0.15, 0.3]) await desktop.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...(await spotOf(words, x)), button: 'left', buttons: 1 })
      await desktop.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...to, button: 'left', buttons: 1 })
      await mouse('mouseReleased', to)
      await until('the bar shows', 5000, async () => ((await desktop.has('Reply to the selected text')) && (await desktop.has('Read aloud'))) || undefined)
      await picture('content-7-selection')
      const chosen = await desktop.js(`getSelection().toString().trim()`)
      await desktop.click('Reply to the selected text')
      await until('the quote is in the box', 5000, async () => (await desktop.js(`document.querySelector('.group-input-area textarea').value.includes('“')`)) || undefined)
      await picture('content-8-quote-pill')
      await desktop.send('Input.insertText', { text: 'I agree' })
      await desktop.press('Enter', 13)
      const got = await until('Mina has it', 20_000, async () => (await ask('groups.open', { channelId })).messages.find((m) => m.text.endsWith('I agree')))
      must(got.text === `> ${chosen}\n\nI agree`, 'Mina reads ' + JSON.stringify(got.text))
      await sleep(500)
      await picture('content-9-sent-quote')
    })
    await check('people name each other and everyone, and each message that names Jo stands out', async () => {
      await desktop.click('Message #design')
      await desktop.send('Input.insertText', { text: '@mi' })
      await until('Mina is offered', 5000, async () => (await desktop.js(`document.querySelector('[role="listbox"] [role="option"]')?.innerText.includes('Mina')`)) || undefined)
      await desktop.press('Enter', 13)
      await desktop.send('Input.insertText', { text: 'and @chan' })
      await until('everyone is offered', 5000, async () => (await desktop.js(`document.querySelector('[role="listbox"] [role="option"]')?.innerText.includes('2 people')`)) || undefined)
      await desktop.press('Tab', 9)
      await desktop.send('Input.insertText', { text: 'lunch?' })
      await desktop.press('Enter', 13)
      const got = await until('Mina has it', 20_000, async () => (await ask('groups.open', { channelId })).messages.find((m) => m.text === '@Mina and @channel lunch?'))
      must(got.everyone === 'channel' && JSON.stringify(got.people) === JSON.stringify([MINA]), 'Mina reads ' + JSON.stringify(got))
      const { messageId } = await say('Yes, @Jo', { people: [JO] })
      await until('it stands out, with Jo as You', 20_000, async () => (await desktop.js(`document.querySelector('${row(messageId)}[data-names-me] .bot-tag-you')?.innerText`)) === '@You' || undefined)
      must(await desktop.js(`!document.querySelector('${row(got.messageId)}[data-names-me]')`), 'Jo’s own message stands out')
      await picture('content-15-names')
    })
    await check('a pasted key is warned of, and taken out', async () => {
      await desktop.click('Message #design')
      await desktop.send('Input.insertText', { text: 'use sk-E5SyntheticKeyForTestsOnly123456AAAAAAAAAAAAAAAA' })
      await until('the warning shows', 5000, async () => (await desktop.has('Remove it')) || undefined)
      await picture('content-10-key-warning')
      await desktop.click('Remove it')
      must((await desktop.js(`document.querySelector('.group-input-area textarea').value`)).trim() === 'use', 'the key is still there')
      await desktop.js(`document.querySelector('.group-input-area textarea').select()`)
      await desktop.press('Backspace', 8)
    })

    await check('in a bot chat too, a double-click on a word selects it, and one beside the message replies to it', async () => {
      // No AI is connected, so the bot answers nothing and nobody outside is asked. Jo's own message is enough.
      const { bot } = await desktop.request('bots.create', { look: { colour: 'teal', accessory: 'glasses' }, name: 'Oven helper', description: 'Knows the oven', clientRequestId: id() })
      const open = `[...document.querySelectorAll('.bot-row')].find((x) => x.innerText.includes('Oven helper') && x.checkVisibility())`
      await until('the bot is listed', 20_000, async () => (await desktop.js(`!!${open}`)) || undefined)
      await desktop.js(`${open}.click()`)
      await until('its chat is open', 20_000, async () => (await desktop.js(`!!document.querySelector('.bot-input-area textarea')`)) || undefined)
      await desktop.js(`document.querySelector('.bot-input-area textarea').focus()`)
      await desktop.send('Input.insertText', { text: 'When does the new oven arrive?' })
      await desktop.press('Enter', 13)
      const mine = `.bot-conversation article.bot-you:not(.is-pending)`
      await until('the message is there and can be replied to', 20_000, async () => (await desktop.js(`!!document.querySelector('${mine} [data-reply-action]')`)) || undefined)
      const pill = () => desktop.js(`document.querySelector('.bot-input-area .bot-replying')?.innerText ?? ''`)
      await selectsWord(await spotOf(mine + ' .bot-markdown', 0.05), 'When does the new oven arrive?', pill)
      await doubleClick(await spotOf(mine, 0.05))
      await until('the reply shows after a double-click beside it', 5000, async () => (await pill()).includes('When does the new oven') || undefined)
      must(!(await desktop.has('Reply to the selected text')), 'the bar for selected text opened too')
      await picture('content-12-bot-double-click-beside')
      await desktop.click('Don\'t reply to this message')
      await until('the reply is taken back', 5000, async () => !(await pill()) || undefined)
      must(bot?.id, 'the bot was not made')
      await desktop.openChannel(GROUP, 'design')
    })

    await check('Jo changes a question, chooses its answer and deletes it, and each is so for both people', async () => {
      const read = async (messageId) => (await ask('groups.messages.get', { channelId, messageIds: [messageId] })).messages[0]
      const minaReads = (what, messageId, is) => until('Mina reads ' + what, 20_000, async () => is(await read(messageId)) || undefined)
      const change = async (op, messageId, more) => ask(op, { channelId, messageId, opId: id(), createdAt: Date.now(), ...more })
      const panel = '.group-replies-panel '
      const under = (messageId, wanted) => until(`the app shows "${wanted}"`, 20_000, async () => (await desktop.js(`document.querySelector('.group-conversation ${row(messageId)} .group-answer')?.innerText.includes(${JSON.stringify(wanted)})`)) || undefined)
      const useIt = async (messageId) => {
        await mouse('mouseMoved', await spotOf(panel + row(messageId) + ' .group-message-text'))
        await desktop.click('Use this answer', 10_000, panel + row(messageId))
      }
      await desktop.write('design', 'Who brings the bread')
      const asked = (await until('Mina has it', 20_000, async () => (await ask('groups.open', { channelId })).messages.find((m) => m.text === 'Who brings the bread'))).messageId
      await desktop.js(`document.querySelector('${row(asked)}').focus()`)
      await desktop.press('e', 69)
      await until('the box is open', 5000, async () => (await desktop.js(`!!document.activeElement?.closest('.group-row-editor')`)) || undefined)
      await desktop.send('Input.insertText', { text: ' on Friday?' })
      await desktop.press('Enter', 13)
      await minaReads('the new words', asked, (m) => m.text === 'Who brings the bread on Friday?' && m.edited)

      const reply = (await say('I do', { parentId: asked, ...(files ? { files: [await upload(image, 'bread.png', 'image/png')] } : {}) })).messageId
      const seen = (await read(reply)).version
      must((await refusal(change('groups.messages.answer', asked, { seen: '0', answer: { messageId: reply, version: seen } }))) === 'access_denied', 'Mina can choose the answer to a question of Jo')
      await until('the reply is counted', 20_000, async () => (await desktop.js(`!!document.querySelector('${row(asked)} .group-replies-line')`)) || undefined)
      await desktop.js(`document.querySelector('${row(asked)} .group-replies-line').click()`)
      await until('the reply is there', 20_000, async () => (await desktop.js(`!!document.querySelector('${panel}${row(reply)}')`)) || undefined)
      await useIt(reply)
      await under(asked, 'Mina, chosen by you')
      await minaReads('who chose what', asked, (m) => m.answer?.state === 'chosen' && m.answer.by === JO && m.answer.message.messageId === reply && m.answer.message.text === 'I do')
      await picture('content-13-answer')
      await change('groups.messages.edit', reply, { seen, text: 'Sam does', mentions: [] })
      await under(asked, 'Answer changed')
      await picture('content-14-answer-changed')
      await useIt(reply)
      await minaReads('the answer as it is now', asked, (m) => m.answer?.state === 'chosen' && m.answer.message.text === 'Sam does')
      // A reply that was edited since somebody read it is not chosen.
      const own = (await say('And who the jam?')).messageId
      const jam = (await say('Me too', { parentId: own })).messageId
      const old = (await read(jam)).version
      await change('groups.messages.edit', jam, { seen: old, text: 'Not me', mentions: [] })
      must((await change('groups.messages.answer', own, { seen: '0', answer: { messageId: jam, version: old } })).state === 'changed' && !(await read(own)).answer, 'words nobody saw were chosen')

      await change('groups.messages.remove', reply, {})
      await under(asked, 'The answer was removed')
      if (files) {
        await until('its picture leaves the app', 10_000, async () => (await desktop.js(`!document.querySelector('${panel}.group-picture')`)) || undefined)
        const bytes = await refusal(ask('groups.files.read', { channelId, messageId: reply, index: 0, offset: '0' }))
        must(bytes !== 'answered', 'the picture of a removed message can still be read')
      }
      await desktop.click('Close replies')
      await mouse('mouseMoved', await spotOf(row(asked) + ' .group-message-text'))
      await desktop.click('More', 10_000, row(asked))
      await desktop.click('Delete for everyone')
      await minaReads('that it is gone', asked, (m) => m.removed?.by === JO && !m.text && !m.answer)
    })

    /** What the channel holds, asked for by somebody who may not have it: every one of these is refused. */
    const closed = async (who, asked) => {
      const got = await Promise.all([
        asked('groups.open', {}),
        ...(reacts ? [asked('groups.messages.get', { messageIds: [question] })] : []),
        ...(files ? [asked('groups.files.read', { messageId: shared, index: 0, offset: '0' })] : [])
      ])
      must(got.every((code) => code === 'access_denied'), `${who} gets ${got.join(', ')}`)
    }
    await check('who is not in the channel reads nothing of it', async () => {
      const { groupId } = await sam.group(GROUP)
      await closed('Sam', (op, input) => refusal(sam.request(op, { groupId, channelId, ...input })))
    })
    await check('once Jo is taken out, the app shows and gets nothing of the channel', async () => {
      const own = (await desktop.request('groups.list', {})).groups.find((g) => g.name === GROUP)
      const { revision } = await ask('groups.info')
      await ask('groups.channels.update', { opId: id(), expectedRevision: revision, channelId, name: 'design', memberIds: [MINA], botIds: [] })
      await until('the messages, reactions and pictures leave the window', 30_000, async () => (await desktop.js(`!document.body.innerText.includes('Which poster') && !document.querySelector('.group-reaction, .group-picture')`)) || undefined)
      await picture('content-11-access-lost')
      const asked = (method, input) => desktop.js(`window.mousse.platformRequest.request(${JSON.stringify(method)}, ${JSON.stringify({ groupId: own.groupId, channelId, ...input })}).then(() => 'answered', (error) => error.code)`)
      await closed('Jo', asked)
      if (!reacts) return
      const left = JSON.stringify(await reactionsOf(question))
      must(left === JSON.stringify([{ emoji: '👍', memberIds: [MINA] }]), 'Mina reads ' + left)
      await react('🎉')
      await sleep(1500)
      must(!(await desktop.js(`!!document.querySelector('.group-reaction')`)), 'a later reaction reached the window')
    })
  }
} catch (error) {
  console.log('stopped:', error.message)
  if (!results.some((r) => !r.passed)) results.push({ name: 'the run', passed: false, why: error.message })
} finally {
  for (const [what, end] of [['a client', () => mina?.stop()], ['a client', () => sam?.stop()], ['the app', () => desktop?.stop()], ['the keyring', () => keyring.stop()], ['the server', () => server.stop()]])
    await Promise.resolve(end()).catch((error) => console.log(`${what} did not end:`, error.message))
  writeFileSync(join(out, 'content-log.txt'), said)
  writeFileSync(join(out, 'content-results.json'), JSON.stringify(results, null, 2))
  rmSync(folder, { recursive: true, force: true })
}
const failed = results.filter((r) => !r.passed)
console.log(failed.length ? `${failed.length} of ${results.length} failed` : `all ${results.length} passed`)
process.exit(failed.length ? 1 : 0)
