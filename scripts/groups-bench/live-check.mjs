// What people do with permissions in a Group, on the real programs together: the built desktop app (Mina, who owns the
// Group), one private Spaces server with no keeper, and native clients for Jo and Sam. Every fault this first found was an
// answer one of them gave correctly and the next one did not take, which no test of one of them alone can see.
//
//   node scripts/groups-bench/live-check.mjs --server <mousse-spaces> --out <folder>
//
// The app starts the Groups client of its own checkout (scripts/build-spaces-client.mjs). Linux, no display and nobody at
// the computer: the system's confirmation is SIMULATED (consent.mjs). All people and words are made up.
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Desktop } from './desktop.mjs'
import { addDevice, NativeDevice } from './device.mjs'
import { Failed, sleep, until } from './lib.mjs'
import { Server } from './server.mjs'

const { values: option } = parseArgs({ options: { server: { type: 'string' }, out: { type: 'string' } } })
if (!option.server || !option.out) throw new Error('--server and --out are needed')
const root = resolve(import.meta.dirname, '../..')
const client = join(root, 'native/spaces-client/target/package/mousse-spaces-client')
const out = resolve(option.out)
mkdirSync(out, { recursive: true })
const folder = mkdtempSync(join(tmpdir(), 'groups-live-'))
const place = (name) => join(folder, name)
const id = () => randomBytes(16).toString('hex')
let said = ''
const log = (who) => (text) => (said += String(text).replace(/^(?=.)/gm, `[${who}] `))

const results = []
/** One thing that has to hold. A failure is told and the rest still runs, unless nothing after it can. */
async function check(name, act, { stops = false } = {}) {
  const start = Date.now()
  try {
    const more = await act()
    results.push({ name, passed: true, ms: Date.now() - start })
    console.log(`passed  ${name}${more ? '  ' + more : ''}`)
    return true
  } catch (error) {
    results.push({ name, passed: false, why: error.message, ms: Date.now() - start })
    console.log(`FAILED  ${name}\n        ${error.message}\n        on screen: ${await screen().catch(() => '?')}`)
    await picture('failed-' + results.length).catch(() => {})
    if (stops) throw error
    // What this one left open is not the next one's fault.
    if (await dialog().catch(() => '')) await desktop.click('Close', 3000).catch(() => {})
    return false
  }
}
const must = (ok, why) => {
  if (!ok) throw new Failed(why)
}

const server = new Server({ binary: resolve(option.server), folder: place('server'), log: log('server') })
const desktop = new Desktop({ home: place('mina'), log: log('app') })
const picture = (name) => desktop.picture(join(out, name + '.png'))
const dialog = () => desktop.js(`document.querySelector('[role=dialog], .bot-about-page')?.innerText.replace(/\\n+/g, ' / ') ?? ''`)
const screen = () => desktop.js(`(() => {
  const cut = (s) => (s.length > 600 ? s.slice(0, 600) + '…' : s)
  const clean = (s) => (s ?? '').replace(/\\s+/g, ' ').trim()
  const dlg = document.querySelector('[role=dialog]')
  if (dlg) return 'dialog: ' + cut(clean(dlg.innerText))
  const head = clean(document.querySelector('.group-conversation .chat-conversation-header')?.innerText)
  const side = [...document.querySelectorAll('.group-details, .group-settings, .group-agent')].map((el) => (el.getAttribute('aria-label') ?? '') + ': ' + clean(el.innerText)).join(' | ')
  const alert = [...document.querySelectorAll('[role=alert]')].filter((el) => el.checkVisibility()).map((el) => clean(el.innerText)).join(' | ')
  return cut([head && 'header: ' + head, side, alert && 'alert: ' + alert].filter(Boolean).join(' || ') || clean(document.body?.innerText))
})()`)

/** Presses what has this role and name (`inside` a container selector when more than one exists), with a real pointer. */
async function press(role, name, inside = 'body') {
  const spot = `(() => {
    const it = [...document.querySelectorAll(${JSON.stringify(inside)})].flatMap((place) => [...place.querySelectorAll('[role=${role}]')]).filter((x) => { const n = x.getAttribute('aria-label') ?? x.innerText.trim(); return (n === ${JSON.stringify(name)} || n.startsWith(${JSON.stringify(name + ', ID')})) && x.checkVisibility() }).at(-1)
    if (!it || it.disabled) return null
    it.scrollIntoView({ block: 'nearest' })
    const r = it.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })()`
  await until(`"${name}" can be pressed`, 15_000, async () => (await desktop.js(spot)) ?? undefined)
  await sleep(200)
  const { x, y } = await desktop.js(spot)
  await desktop.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
  for (const type of ['mousePressed', 'mouseReleased']) await desktop.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
  await sleep(300)
}
/** A bot's Agent settings, on the page of who can use it. */
async function openAccess(name) {
  await desktop.click('Agent settings of ' + name)
  await until('its settings are there', 20_000, async () => (await desktop.js(`(() => {
    const row = document.querySelector('.group-agent [data-about-page="use"]')
    row?.click()
    return !!row
  })()`)) || undefined)
}
/** A change that the system confirms (simulated), pressed once. It has to be over with that one press. */
async function confirmed(button, { allowUnplaced = false } = {}) {
  await desktop.armConsent()
  await desktop.click(button)
  return until(`"${button}" is confirmed on the first press`, 25_000, async () => {
    // Drawn from the same answer as Add my bot, which is out of sight in its menu.
    const ready = !allowUnplaced || await desktop.js(`!!document.querySelector('.group-private-open')`)
    const now = await dialog()
    if (/Can’t confirm|could not|Nothing was/.test(now)) throw new Failed('the dialog says: ' + now)
    if (allowUnplaced && /was added, but it (isn’t in|couldn’t be put in)/.test(now)) {
      return /isn’t in/.test(now) ? 'pending' : 'refused'
    }
    // During a feature refresh the sheet can temporarily unmount. Wait
    // for the permission to return before treating its absence as success.
    if (now || !ready) return undefined
    return 'closed'
  })
}

/** Somebody else's own native client, as their app would use it: a live watch before anything private is asked. */
async function as(who, act) {
  const device = new NativeDevice({ binary: client, folder: place(who) })
  try {
    const group = await device.group('Harbour Bakery').catch((error) => {
      throw new Failed(`${who}: ${error.message}`)
    })
    const { groupId } = group
    await device.request('groups.watch', { groupId, channelIds: group.channels.map((c) => c.channelId), resume: true })
    const { methods, private: hasPrivate } = await device.request('groups.features', { groupId })
    return await act({
      group, methods, hasPrivate,
      channel: (name) => group.channels.find((c) => c.name === name)?.channelId,
      ask: (op, input = {}) => device.request(op, { groupId, ...input })
    })
  } finally {
    await device.stop()
  }
}
const refusal = (promise) => promise.then(() => 'answered', (error) => error.code ?? error.message)

const SECRET = 'Can we keep the new price between us?', REPLY = 'Yes. Only the two of us know.'
let ledger, conversationId, minaFolder
try {
  await check('the server, the Group and three people are there', async () => {
    await server.prepare()
    minaFolder = await desktop.makeProfile()
    const keys = { mina: await server.keygen('mina.key'), jo: await server.keygen('jo.key'), sam: await server.keygen('sam.key') }
    const { group } = await server.makeGroup({ name: 'Harbour Bakery', owner: 'Mina', ownerKey: 'mina.key', member: 'Jo', memberPublicKey: keys.jo })
    await server.cli(server.data, 'mina.key', group, 'apply', await server.cli('op'), '2', 'member', 'Sam', keys.sam)
    for (const [who, to] of [['mina', minaFolder], ['jo', place('jo')], ['sam', place('sam')]]) server.provision(to, { profileId: id(), groups: [group], keys: { [group]: who + '.key' } })
    await server.start()
    // Mina's client first: with her first list it signs that this Group is kept by this one server.
    const mina = new NativeDevice({ binary: client, folder: minaFolder })
    try {
      const { groupId } = await mina.group()
      let info = await mina.request('groups.info', { groupId })
      ;({ botId: ledger } = await mina.request('groups.bots.register', { groupId, opId: id(), expectedRevision: info.revision, name: 'Ledger' }))
      info = await mina.request('groups.info', { groupId })
      const member = (name) => info.members.find((m) => m.name === name).memberId
      await mina.request('groups.channels.create', { groupId, opId: id(), expectedRevision: info.revision, name: 'design', memberIds: [member('Mina'), member('Jo')], botIds: [ledger] })
    } finally {
      await mina.stop()
    }
    for (const [who, channel, text] of [['sam', 'general', 'The new oven arrives on Tuesday.'], ['jo', 'design', 'Shall we show it to Sam next week?']])
      await as(who, ({ ask, channel: at }) => ask('groups.send', { channelId: at(channel), clientMessageId: id(), text, mentions: [] }))
  }, { stops: true })

  await check('the app opens a Group with private conversations (the watch answer says `private`)', async () => {
    await desktop.start()
    await desktop.enter()
    await desktop.openChannel('Harbour Bakery', 'design')
    await until('the messages are there', 20_000, async () => (await desktop.transcript())?.some((m) => m.text.includes('Sam next week')) || undefined)
    await picture('1-open')
  }, { stops: true })

  await check('the app declared owner device abilities to the Groups client', async () => {
    const stampPath = join(root, 'native/spaces-client/target/package/SPACES_COMMIT')
    let stamp
    try {
      stamp = readFileSync(stampPath, 'utf8').trim()
    } catch (error) {
      throw new Failed(`could not read ${stampPath}: ${error.message}`)
    }
    const pipeSource = readFileSync(join(root, 'src/mms/groups/pipe.ts'), 'utf8')
    const block = /UNCAPPED_COMMITS[^=]*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(pipeSource)
    must(block, 'could not find UNCAPPED_COMMITS in src/mms/groups/pipe.ts')
    const uncappedCommits = new Set([...block[1].matchAll(/'([0-9a-f]{64})'/g)].map((m) => m[1]))
    if (!uncappedCommits.has(stamp)) return `skipped (stamp ${stamp.slice(0, 8)} is not in UNCAPPED_COMMITS)`
    must(
      /\[app\].*\[groups\] abilities declared/.test(said),
      `app log lacks "[groups] abilities declared" for staged SPACES_COMMIT ${stamp}`
    )
    return 'declared'
  })

  await check('a bot that nobody was given says Nobody, and a member is told nothing', async () => {
    await desktop.click('Channel info')
    await openAccess('Ledger')
    await until('the sheet is there', 20_000, async () => /Answer questions/.test(await dialog()) || undefined)
    const chosen = await desktop.js(`document.querySelector('[role=radiogroup][aria-label="Answer questions"] [aria-checked=true]')?.textContent`)
    must(chosen === 'Nobody', 'the sheet says ' + chosen)
    await picture('2-nobody')
    await desktop.click('Back')
    await picture('2b-agent-settings')
    await desktop.click('Close Agent settings')
    const told = await as('jo', ({ ask }) => ask('groups.rights.read', { botId: ledger }))
    must(told.set === false && !told.abilities.length && !told.canEdit, 'Jo is told ' + JSON.stringify(told))
  })

  await check('a role is saved with one press, though its own event comes before its answer', async () => {
    await desktop.click('Group settings')
    await desktop.click('Roles')
    await desktop.click('Add role')
    await desktop.fill('Role name', 'Finance')
    await press('switch', 'Jo')
    await confirmed('Add role')
    await picture('3-role')
  })

  await check('a bot is given to that role with one press, and only its people may ask', async () => {
    await desktop.openChannel('Harbour Bakery', 'design')
    if (!(await desktop.has('Agent settings of Ledger'))) await desktop.click('Channel info')
    await openAccess('Ledger')
    await until('the sheet is there', 20_000, async () => /Answer questions/.test(await dialog()) || undefined)
    await press('radio', 'Choose', '[role=radiogroup][aria-label="Answer questions"]')
    await desktop.click('Add a role or a person: Answer questions')
    await press('checkbox', 'Finance')
    await confirmed('Save')
    // The page closes at once and the save goes on behind it: the server has it only when the app stops saying so.
    await until('the app has saved who can use Ledger', 25_000, async () => {
      const said = await desktop.js(`document.querySelector('.group-agent [data-about-page="use"]')?.innerText ?? ''`)
      if (/Not saved|Needs review|Not confirmed|Couldn’t save/.test(said)) throw new Failed('the app says: ' + said)
      return (said && !/Saving/.test(said)) || undefined
    })
    const [jo, sam] = await Promise.all(['jo', 'sam'].map((who) => as(who, ({ ask }) => ask('groups.rights.read', { botId: ledger }))))
    must(jo.abilities.length === 1 && !jo.abilities[0].to.length, 'Jo is told ' + JSON.stringify(jo.abilities))
    must(!sam.abilities.length, 'Sam is told ' + JSON.stringify(sam.abilities))
    const denied = await as('sam', ({ ask }) => refusal(ask('groups.rights.save', { botId: ledger, opId: id(), expectedVersion: sam.version, abilities: [{ abilityId: 'answer', version: 1, to: [{ kind: 'everyone' }] }] })))
    must(denied === 'access_denied', 'Sam changes it: ' + denied)
  })

  const heads = () => as('sam', async ({ ask, group }) => JSON.stringify([group.channels.map((c) => [c.name, c.channelId]), group.revision, await ask('groups.open', { channelId: group.channels.find((c) => c.name === 'general').channelId }).then((p) => p.head)]))
  let before
  const privateMessageVisible = () => desktop.js(`[...document.querySelectorAll('.group-private article')].some((e) => e.innerText.includes(${JSON.stringify(SECRET)}))`)
  const sent = await check('a private conversation is written and read back in the app (the client names each send)', async () => {
    before = await heads()
    await desktop.openChannel('Harbour Bakery', 'design')
    await desktop.click('Private')
    await desktop.click('Add a bot or a person')
    await press('checkbox', 'Jo')
    const readers = await until('the readers are named', 20_000, async () => {
      const words = await desktop.js(`document.querySelector('.group-private-to .group-private-readers')?.innerText ?? ''`)
      return /^Only/.test(words) ? words : undefined
    })
    must(readers === 'Only you and Jo', 'before it is sent it says ' + readers)
    await desktop.js(`document.querySelector('textarea[aria-label="Ask privately"], [contenteditable][aria-label="Ask privately"]').focus()`)
    await desktop.send('Input.insertText', { text: SECRET })
    await picture('4-private-draft')
    await desktop.press('Enter', 13)
    await until('the words can be read in the conversation', 25_000, async () => (await privateMessageVisible()) || undefined)
    await picture('5-private')
    return readers
  })

  await check('her own words are not new to her', async () => {
    must(sent && await privateMessageVisible(), 'the sent private message must be visible before checking unread status')
    const unread = await desktop.js(`[...document.querySelectorAll('.groups-tree [aria-label*="unread"], .group-details [aria-label*="unread"]')].map((e) => e.getAttribute('aria-label')).join()`)
    must(!/private/i.test(unread), 'it says ' + unread)
  })

  await check('the other reader lists it, opens it and answers', async () => {
    await as('jo', async ({ ask, channel, hasPrivate }) => {
      must(hasPrivate === true, 'Jo is offered no private conversations')
      const { conversations } = await ask('groups.private.list', { channelId: channel('design') })
      must(conversations.length === 1 && conversations[0].unread === 1, 'Jo lists ' + JSON.stringify(conversations.map((c) => [c.count, c.unread])))
      conversationId = conversations[0].conversationId
      const { page, audienceVersion } = await ask('groups.private.open', { conversationId })
      must(page.messages.map((m) => m.text).join() === SECRET, 'Jo reads ' + JSON.stringify(page.messages.map((m) => m.text)))
      await ask('groups.private.send', { conversationId, clientMessageId: id(), text: REPLY, mentions: [], audienceVersion })
    })
    await until('Mina sees the answer', 25_000, async () => (await desktop.js(`[...document.querySelectorAll('.group-private article')].some((e) => e.innerText.includes(${JSON.stringify(REPLY)}))`)) || undefined)
    await picture('6-answered')
  })

  await check('somebody who is not in it can not open it, and can not tell that there is one', async () => {
    await as('sam', async ({ ask, group }) => {
      for (const { channelId, name } of group.channels) {
        const { conversations } = await ask('groups.private.list', { channelId })
        must(!conversations.length, `Sam lists one in #${name}`)
      }
      must(conversationId, 'there is no conversation to try')
      const real = await refusal(ask('groups.private.open', { conversationId }))
      const made = await refusal(ask('groups.private.open', { conversationId: id() }))
      must(real !== 'answered' && real === made, `a real one answers ${real}, one there is not ${made}`)
    })
    must(before === (await heads()), 'what Sam sees of the channels changed')
    must(!(await as('sam', ({ ask, channel }) => ask('groups.open', { channelId: channel('general') }))).messages.some((m) => [SECRET, REPLY].includes(m.text)), 'Sam reads it in #general')
  })

  await check('the plus beside Bots opens its menu on a click, and Create group bot its dialog', async () => {
    if (!(await desktop.has('Add a bot'))) await desktop.click('Channel info')
    const items = () => desktop.js(`[...document.querySelectorAll('[role=menu] [role=menuitem]')].map((x) => x.innerText.trim()).join()`)
    await until('the plus is there', 20_000, async () => (await desktop.has('Add a bot')) || undefined)
    const { x, y } = await desktop.js(`(() => { const r = document.querySelector('[aria-label="Add a bot"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
    await desktop.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await sleep(800)
    must(!(await items()), 'resting the pointer on the plus opened the menu')
    await desktop.click('Add a bot')
    await until('both choices are there', 20_000, async () => (await items()) === 'Create group bot,Add my bot' || undefined)
    await picture('6b-bots-menu')
    // From the press to the first frame that shows the dialog, by the window's own clock.
    await desktop.js(`void (window.groupBotOpened = new Promise((done) => addEventListener('pointerdown', () => {
      const from = performance.now()
      const look = () => requestAnimationFrame(() => (document.querySelector('[role=dialog]') ? done(Math.round(performance.now() - from)) : look()))
      look()
    }, { capture: true, once: true })))`)
    await desktop.click('Create group bot')
    await until('the Group bot dialog is there', 20_000, async () => /^New group bot/.test(await dialog()) || undefined)
    const opened = await desktop.js('window.groupBotOpened')
    await picture('6c-create-group-bot')
    await desktop.click('Next')
    await until('its second step is there', 20_000, async () => /What should it do/.test(await dialog()) || undefined)
    await picture('6d-create-group-bot-about')
    await desktop.click('Close')
    must(opened < 1000, `the dialog took ${opened} ms`)
    return `dialog ${opened} ms after the press`
  })

  await check('what a new Group bot can run on is there without a question to the Group server', async () => {
    const { groups } = await desktop.request('groups.list', {})
    const { groupId, myMemberId: memberId } = groups.find((g) => g.name === 'Harbour Bakery')
    const { channels } = await desktop.request('groups.info', { groupId })
    const at = { groupId, channelId: channels.find((c) => c.name === 'general').channelId, memberId }
    const timed = (method) => desktop.js(`(async () => {
      const from = performance.now()
      await window.mousse.platformRequest.request(${JSON.stringify(method)}, ${JSON.stringify(at)})
      return Math.round(performance.now() - from)
    })()`)
    const choices = await timed('groups.responders.choices')
    const list = await timed('groups.responders.list')
    must(choices < 1000, `the choices took ${choices} ms`)
    return `choices ${choices} ms, list ${list} ms`
  })

  await check('one of her own bots joins once, with only what she gave', async () => {
    await desktop.request('bots.create', { look: { colour: 'teal', accessory: 'glasses' }, name: 'Travel planner', description: 'Finds trips', clientRequestId: id() })
    await desktop.openChannel('Harbour Bakery', 'design')
    if (!(await desktop.has('Agent settings of Ledger'))) await desktop.click('Channel info')
    await desktop.click('Add a bot')
    await desktop.click('Add my bot')
    await desktop.click('Your bot')
    await press('option', 'Travel planner')
    await until('its choices are there', 20_000, async () => /Answer questions/.test(await dialog()) || undefined)
    await desktop.js(`document.querySelector('[role=radiogroup][aria-label="Answer questions"]').scrollIntoView({ block: 'center' })`)
    await press('radio', 'Everyone', '[role=radiogroup][aria-label="Answer questions"]')
    await picture('7-own-bot')
    const notes = '[role=radiogroup][aria-label="Answers from my private notes"]'
    await desktop.js(`document.querySelector('${notes}').scrollIntoView({ block: 'center' })`)
    must(await desktop.js(`document.querySelector('${notes} [aria-checked=true]')?.textContent.trim() === 'Nobody'`),
      'private notes were already granted')
    await picture('7a-private-notes-default')
    await press('radio', 'Choose', notes)
    await desktop.click('Add a role or a person: Answers from my private notes')
    await press('checkbox', 'Mina (you)')
    await desktop.js(`document.querySelector('button[aria-label="Add a role or a person: Answers from my private notes"]').scrollIntoView({ block: 'center' })`)
    await desktop.click('Add a role or a person: Answers from my private notes')
    await picture('7b-private-notes-owner')
    const outcome = await confirmed('Add Travel planner', { allowUnplaced: true })
    if (outcome !== 'closed') await desktop.click('Close')
    const { groups } = await desktop.request('groups.list', {})
    const { groupId } = groups.find((g) => g.name === 'Harbour Bakery')
    const info = await desktop.request('groups.info', { groupId })
    const added = info.bots.filter((b) => b.name === 'Travel planner')
    must(added.length === 1, `Mina sees it ${added.length} times`)
    // The Group just changed, so the app renews what it knows of its permissions: a read in that moment is asked again.
    const own = await until("the app can read the bot's rights", 20_000, async () => {
      const read = await desktop.js(`window.mousse.platformRequest.request('groups.rights.read', ${JSON.stringify({ groupId, botId: added[0].botId })}).then((rights) => ({ rights }), (error) => ({ code: String(error?.code) }))`)
      must(read.rights || read.code === 'cannot_check', 'the rights can not be read: ' + read.code)
      return read.rights
    })
    must(own.privateAnswers?.length === 1 && own.privateAnswers[0].kind === 'person' &&
      own.privateAnswers[0].memberId === info.myMemberId, 'the private grant did not name Mina alone')
    await as('jo', async ({ ask }) => {
      const { bots } = await ask('groups.info')
      const mine = bots.filter((b) => b.name === 'Travel planner')
      must(mine.length === 1, `Jo sees it ${mine.length} times`)
      must(mine[0].botId === added[0].botId, 'Mina and Jo see different bots')
      const { abilities, canEdit, privateAnswers } = await ask('groups.rights.read', { botId: mine[0].botId })
      must(!canEdit && !privateAnswers?.length && abilities.every((a) => !a.to.length), 'Jo can see private grants')
    })
    // Joining the Group is not all: her app has to know that it went through, and who reads the channel now.
    await until('her own app shows the bot, and who can read the channel', 30_000, async () => {
      const sheet = await dialog()
      if (/Can’t confirm|could not|Nothing was/.test(sheet)) throw new Failed('the dialog says: ' + sheet)
      if (sheet) return undefined
      const details = await desktop.js(`document.querySelector('.group-details[aria-label="Channel info"]')?.innerText ?? ''`)
      return (/who can read/i.test(details) && (outcome !== 'closed' || details.includes('Travel planner'))) || undefined
    })
    await picture('8-own-bot-here')
    must(!said.includes("operation: 'groups.personal.add'"), 'the app logged a failed personal admission')
    return outcome === 'closed' ? undefined : `placement: ${outcome}`
  })
  const { confirmed: yes, cancelled } = await desktop.consentAnswers()
  console.log(`SIMULATED system confirmations: ${yes} confirmed, ${cancelled} cancelled`)

  // The badge of #general in the sidebar, while Mina looks at #design. Private conversations have a badge of their own.
  const HOME = 'Harbour Bakery'
  const badge = () => desktop.js(`document.querySelector('.groups-tree section[aria-label="${HOME}"] button[aria-label="Open #general"] small[aria-label$=" unread"]')?.textContent ?? ''`)
  const arrived = (text) => as('sam', ({ ask, channel }) => until(`"${text}" is in the channel`, 20_000, async () => (await ask('groups.open', { channelId: channel('general') })).messages.some((m) => m.text === text) || undefined))
  /** The message is there, the app had time to count it, and the badge says this. */
  const counted = async (text, wanted, why) => {
    await arrived(text)
    await sleep(3000)
    const now = await badge()
    must(now === wanted, `${why}: the badge says "${now}", not "${wanted}"`)
  }
  const joWrites = (text) => as('jo', ({ ask, channel }) => ask('groups.send', { channelId: channel('general'), clientMessageId: id(), text, mentions: [] }))

  await check('her own message in a channel she left at once counts nowhere', async () => {
    await desktop.openChannel(HOME, 'general')
    await desktop.write('general', 'The oven is here.')
    // This computer has no keyring to keep the message until it is sent, so the app asks first.
    await desktop.click('Send anyway')
    await desktop.openChannel(HOME, 'design')
    await counted('The oven is here.', '', 'her own message')
    await desktop.click('Collapse ' + HOME)
    const folded = await desktop.js(`document.querySelector('.groups-tree section[aria-label="${HOME}"] small[aria-label$=" unread"]')?.textContent ?? ''`)
    await picture('9-own-message-not-unread')
    await desktop.click('Expand ' + HOME)
    must(folded === '', `the folded Group says "${folded}"`)
  })
  await check("another person's message counts once, and her own after it adds nothing", async () => {
    await joWrites('Great, I will bring the trays.')
    await counted('Great, I will bring the trays.', '1', "Jo's message")
    const { groupId, channels } = (await desktop.request('groups.list', {})).groups.find((g) => g.name === HOME)
    await desktop.request('groups.send', { groupId, channelId: channels.find((c) => c.name === 'general').channelId, clientMessageId: id(), text: 'Thank you, Jo.', mentions: [] })
    await counted('Thank you, Jo.', '1', 'her own message after it')
    await picture('10-one-unread')
  })
  const tablet = new NativeDevice({ binary: client, folder: (server.provision(place('tablet'), { profileId: id(), groups: [] }), place('tablet')) })
  try {
    await check('the same after the app starts again, with a message from her second computer meanwhile', async () => {
      await desktop.stop()
      const first = new NativeDevice({ binary: client, folder: minaFolder })
      try {
        await addDevice({ approver: first, added: tablet, group: HOME })
      } finally {
        await first.stop()
      }
      await tablet.write('Written on the other computer.', { group: HOME })
      await desktop.start()
      await desktop.enterAgain()
      await desktop.openChannel(HOME, 'design')
      await counted('Written on the other computer.', '1', 'after the start')
      await picture('11-after-start')
    })
    await check('a message from her second computer raises no badge in the open app, and the next one of Jo does', async () => {
      await tablet.write('And one more from there.', { group: HOME })
      await counted('And one more from there.', '1', 'the message of the second computer')
      await joWrites('The trays are here.')
      await counted('The trays are here.', '2', "Jo's second message")
      await picture('12-two-unread')
    })
    await check('after the Group server comes back, what was written meanwhile counts once, and her own adds nothing', async () => {
      // The app stays open and loses its connection. Her second computer and Jo write as soon as the server is back,
      // most likely before the app has caught up, so the app gets them as it catches up.
      await server.stop()
      await sleep(2000)
      await server.start()
      // Each is asked again until the server answers it, and the same message given again is the same message.
      const away = { clientMessageId: id(), text: 'Written while the app was away.', mentions: [] }
      await until('her second computer can write again', 30_000, async () => (await tablet.send({ ...(await tablet.place({ group: HOME })), ...away }), true))
      await joWrites('The oven works.')
      await arrived('The oven works.')
      await until('the app counts what came while it was away', 60_000, async () => ((await badge()) === '3' ? true : undefined))
      // Nothing that arrives later from the catch-up may count it again.
      await sleep(5000)
      const now = await badge()
      must(now === '3', `after the reconnect the badge says "${now}", not "3"`)
      await picture('13-after-reconnect')
    })
  } finally {
    await tablet.stop().catch((error) => console.log('the second computer did not end:', error.message))
  }
} catch (error) {
  console.log('stopped:', error.message)
} finally {
  await desktop.stop().catch((error) => console.log('the app did not end:', error.message))
  await server.stop().catch((error) => console.log('the server did not end:', error.message))
  writeFileSync(join(out, 'log.txt'), said)
  writeFileSync(join(out, 'results.json'), JSON.stringify(results, null, 2))
  rmSync(folder, { recursive: true, force: true })
}
const failed = results.filter((r) => !r.passed)
console.log(failed.length ? `${failed.length} of ${results.length} failed` : `all ${results.length} passed`)
process.exit(failed.length || !results.some((r) => r.name.startsWith('one of her own bots')) ? 1 : 0)
