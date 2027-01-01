// Opt-in live check proving that an added personal bot actually starts under a real GNOME keyring, replies via a
// loopback model stand-in, respects allowed/non-allowed permissions, and recovers after a failed start without joining
// twice. Leaves scripts/groups-bench/live-check.mjs unchanged.
//
//   node scripts/groups-bench/bot-startup-check.mjs --server <mousse-spaces> --out <folder> [--split-reply | --group-setup | --schedules | --guarded-reads]
//
// With --split-reply: runs the reusable owner streaming + local MCP tool + [NEXT MESSAGE] split-reply scenario ONLY
// when this checkout has src/mms/groups/bots/replyMessages.ts. Otherwise logs a skip and exits 0.
// With --group-setup: runs ONLY a whole Group setup (src/mms/groups/setup): a bot proposes it with its own tool, its owner
// agrees on the card, one step is refused and tried again, and Mousse restarts in the middle.
// The system's check is the bench's stand-in for the app's own dialog (consent.mjs).
// With --guarded-reads: runs ONLY a bot that reads another channel, whose answer the server takes only at the revision its
// readers were checked at, also after the server was away.
// With --schedules: runs ONLY a channel's schedule (src/mms/groups/schedules) on the app's own scheduler and clock: one that
// fires, one that is due while the app is closed, and one that is paused. A schedule runs at a full minute of the day, so
// each is set to one that is 1 to 2 minutes away.
import { createHash, randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Desktop } from './desktop.mjs'
import { addDevice, NativeDevice } from './device.mjs'
import { keyringHere } from './keyring.mjs'
import { Failed, sleep, until } from './lib.mjs'
import { ModelStandin } from './model-standin.mjs'
import { Server } from './server.mjs'

const { values: option } = parseArgs({
  options: {
    server: { type: 'string' },
    out: { type: 'string' },
    'split-reply': { type: 'boolean', default: false },
    'group-setup': { type: 'boolean', default: false },
    schedules: { type: 'boolean', default: false },
    'guarded-reads': { type: 'boolean', default: false }
  }
})
if (!option.server || !option.out) throw new Error('--server and --out are needed')

const root = resolve(import.meta.dirname, '../..')
const client = join(root, 'native/spaces-client/target/package/mousse-spaces-client')
const out = resolve(option.out)
mkdirSync(out, { recursive: true })

if (option['split-reply'] && !existsSync(join(root, 'src/mms/groups/bots/replyMessages.ts'))) {
  const skipped = [{ name: 'split-reply scenario', passed: true, skipped: true, why: 'src/mms/groups/bots/replyMessages.ts is absent on this branch' }]
  console.log('skipped  split-reply scenario: src/mms/groups/bots/replyMessages.ts is absent on this branch')
  writeFileSync(join(out, 'bot-startup-results.json'), JSON.stringify(skipped, null, 2))
  process.exit(0)
}

const folder = mkdtempSync(join(tmpdir(), 'groups-bot-start-'))
const place = (name) => join(folder, name)
const id = () => randomBytes(16).toString('hex')
let said = ''
const log = (who) => (text) => (said += String(text).replace(/^(?=.)/gm, `[${who}] `))
const must = (ok, why) => {
  if (!ok) throw new Failed(why)
}

const results = []
async function check(name, act, { stops = false } = {}) {
  const start = Date.now()
  try {
    const more = await act()
    results.push({ name, passed: true, ms: Date.now() - start })
    console.log(`passed  ${name}${more ? '  ' + more : ''}`)
    return true
  } catch (error) {
    results.push({ name, passed: false, why: error.message, ms: Date.now() - start })
    // What the model was asked, and what the bot said, tell where an answer was lost.
    const heard = desktop && groupId && botId ? await botSaid().catch((e) => 'not read: ' + e.message) : 'no bot yet'
    console.log(`        model ${JSON.stringify(model.stats)}, tools offered ${JSON.stringify(model.offered ?? [])}, bot said ${JSON.stringify(heard)}`)
    console.log(`FAILED  ${name}\n        ${error.message}`)
    if (stops) throw error
    return false
  }
}

const server = new Server({ binary: resolve(option.server), folder: place('server'), log: log('server') })
const keyring = keyringHere({ home: place('keyring'), log: log('keyring') })
const SPLIT_TRIGGER = 'BENCH_SPLIT_REPLY'
const SEND_TRIGGER = 'BENCH_SEND'
const SENT_NOTE = 'Rolls are ready at nine.'
const WAITS = 'It waits for you in our own chat.'
const OVENS = 'Oven three is free on Monday.'
/** One pixel, a whole PNG. */
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const TWO_MESSAGES = 'BENCH_TWO_MESSAGES'
const ASK_TRIGGER = 'BENCH_ASK_BOT'
const CROWD_TRIGGER = 'BENCH_ASK_CROWD'
const CODE_QUESTION = 'Which delivery code did I write?'
/** Jo's bots, which nothing runs: more than one message could ask at first (32). */
const crowd = []
const SETUP_TRIGGER = 'BENCH_SETUP'
/** What a bot that is asked about codes got to read: every code in it, its channel's earlier messages included. */
const CODES_QUESTION = 'Which codes can you see?'
const HELD_QUESTION = 'And which code is the newest?'
/** What the schedule asks at its three times, and what the model answers to each: a bot's turn has more in it than its question. */
const SCHEDULED = ['Which ovens are free this morning?', 'What came in while we were closed?', 'This one is never asked.']
const answerTo = (words) => `My answer to: ${words}`
/** The scheduled question in each request of the model. */
const askedModel = []
/** What the bot's tool answered the model, for a run that fails there. */
let setupSaid = 'nothing'
const model = new ModelStandin(option.schedules ? {
  // `text` is the question without the channel's earlier messages. With none of these in it, or several, the answer counts for none.
  oneShotReply: (text) => {
    const found = SCHEDULED.filter((words) => text.includes(words))
    askedModel.push(...found)
    return found.length === 1 ? answerTo(found[0]) : `No single scheduled question: ${found.length}`
  }
} : option['group-setup'] || option['guarded-reads'] ? {
  // The model of a chat on Pi reaches a tool of the catalogue through this one (`botCatalogue.ts`). Its arguments are the
  // plan, which has IDs that are only known later.
  toolName: 'use_tool',
  toolArgs: { tool: 'group_setup_propose', arguments: {} },
  toolTrigger: SETUP_TRIGGER,
  engineReply: (_text, messages) => {
    setupSaid = JSON.stringify(messages.findLast((message) => message?.role === 'tool')?.content ?? 'nothing')
    return 'The whole plan is on the card.'
  },
  ...(option['guarded-reads'] ? { oneShotReply: (_text, given) => `I can see: ${[...new Set(given.match(/PLUM-\d+/g) ?? [])].join(' ') || 'no code'}` } : {})
} : option['split-reply'] ? {
  toolName: 'bench_note',
  toolArgs: { note: 'solo-group-note' },
  toolTrigger: SPLIT_TRIGGER,
  engineReply: 'one\n[NEXT MESSAGE]\ntwo',
  more: [{ toolName: 'bench_send', toolArgs: { note: SENT_NOTE }, toolTrigger: SEND_TRIGGER, engineReply: WAITS }],
  oneShotReply: (text) => `Bench reply: ${text.replace(/\s+/g, ' ').trim().slice(0, 80)}`
} : {
  // The first bot asks the second by its tag. The second, asked with those words, tags the first one back.
  oneShotReply: (text, given) => text.includes(CODE_QUESTION) ? `Jo wrote ${/PLUM-\d+/.exec(given)?.[0] ?? 'nothing I can see'}` : text.includes(CROWD_TRIGGER) ? `All of you: ${crowd.map((one) => `<@${one}>`).join(' ')}` : text.includes(ASK_TRIGGER) ? `Over to <@${asking.other}>` : text.includes('Over to @') ? `Back to <@${botId}>`
    : text.includes(TWO_MESSAGES) ? 'First half.\n[NEXT MESSAGE]\nSecond half.' : `Bench reply: ${text.replace(/\s+/g, ' ').trim().slice(0, 80)}`
})

let desktop, groupId, botId, botChannel
/** Whether the Groups client the app ships can carry files. If it can, a step that finds none has failed. */
let clientFiles
/** The same for answers that the server takes only from who was checked. */
let clientGuards
/** The same for bots that ask each other. `other`: the bot that is asked. */
const asking = { offered: false, other: '' }
const reads = async (device) => {
  const { capabilities } = await device.ready
  clientFiles = capabilities.includes('groups.files.begin')
  asking.offered = capabilities.includes('groups.bots.asks')
  clientGuards = capabilities.includes('groups.bots.reply.guarded')
}
const botSaid = async () => (await desktop.request('groups.open', { groupId, channelId: botChannel })).messages.filter((m) => m.botId === botId).map((m) => m.text)
const picture = (name) => desktop?.picture(join(out, name + '.png'))
const dialog = () => desktop.js(`document.querySelector('[role=dialog]')?.innerText.replace(/\\n+/g, ' / ') ?? ''`)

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

async function confirmed(button) {
  await desktop.armConsent()
  await desktop.click(button)
  return until(`"${button}" is confirmed on the first press`, 25_000, async () => {
    const now = await dialog()
    if (/Can’t confirm|could not|Nothing was/.test(now)) throw new Failed('the dialog says: ' + now)
    if (/was added, but it (isn’t in|couldn’t be put in)/.test(now)) return /isn’t in/.test(now) ? 'pending' : 'refused'
    return now ? undefined : 'closed'
  })
}

/** Another member whose client tells when the server has a bot. Without one only the window is timed. */
let witness
/**
 * `confirmed` for "Add <name>", which also says when the server had the bot and when the window closed. The limit is that
 * of `confirmed`: past it the step fails all the same, and the 30 s after it only tell where the time went.
 */
async function timedAdd(name) {
  const start = Date.now()
  const at = {}
  let over = false
  const looking = witness && as(witness.group, witness.who, async ({ ask }) => {
    while (!over && at.server === undefined) {
      if ((await ask('groups.info')).bots.some((b) => b.name === name)) at.server = Date.now() - start
      else await sleep(500)
    }
  }).catch((error) => console.log('        the other member could not look: ' + error.message))
  try {
    const outcome = await confirmed(`Add ${name}`)
    at.window = Date.now() - start
    return outcome
  } catch (error) {
    await until('the window closes late', 30_000, async () => (await dialog()) === '' || undefined).then(() => { at.window = Date.now() - start }, () => undefined)
    throw error
  } finally {
    if (witness && at.server === undefined) await until('the server has it', 5000, () => at.server).catch(() => undefined)
    over = true
    await looking
    const when = (ms) => (ms === undefined ? 'not within ' + (Date.now() - start) + ' ms' : `after ${ms} ms`)
    console.log(`        adding ${name}: ${witness ? 'on the server ' + when(at.server) + ', ' : ''}closed in the window ${when(at.window)}`)
  }
}

async function as(groupName, who, act) {
  const device = new NativeDevice({ binary: client, folder: place(who) })
  try {
    const group = await device.group(groupName)
    await device.request('groups.watch', { groupId: group.groupId, channelIds: group.channels.map((c) => c.channelId) })
    return await act({
      group,
      /** Puts files with a message of this device: each `[name, type, bytes]`, whole. */
      upload: (channelId, files) => Promise.all(files.map(async ([name, type, bytes]) => {
        let { uploadId, offset } = await device.request('groups.files.begin', { groupId: group.groupId, channelId, name, type, size: String(bytes.length), sha256: createHash('sha256').update(bytes).digest('hex') })
        while (Number(offset) < bytes.length) ({ offset } = await device.request('groups.files.part', { uploadId, offset, data: bytes.subarray(Number(offset), Number(offset) + 131072).toString('base64') }))
        return uploadId
      })),
      channel: (name) => group.channels.find((c) => c.name === name)?.channelId,
      ask: (op, input = {}) => device.request(op, { groupId: group.groupId, ...input })
    })
  } finally {
    await device.stop()
  }
}

/** Every message of a channel. `groups.open` gives only the newest page, from which older ones drop out as new ones come. */
async function wholeChannel(ask, channelId) {
  let { messages } = await ask('groups.open', { channelId })
  const all = [...messages]
  while (messages.length && messages[0].sequence !== '1') {
    ;({ messages } = await ask('groups.history', { channelId, before: messages[0].sequence }))
    all.unshift(...messages)
  }
  return all
}

/**
 * Before the app starts: another device of the owner, `mina-2`, with a key of its own. With a copy of the app's key the
 * server takes both for one device, and the first thing `mina-2` watches puts its seal key in the place of the app's. From
 * then until its Group changes the app can't read what its owner's bots may do (`cannot_check`).
 */
async function secondDevice(group, appFolder) {
  server.provision(place('mina-2'), { profileId: id(), groups: [] })
  const first = new NativeDevice({ binary: client, folder: appFolder })
  const second = new NativeDevice({ binary: client, folder: place('mina-2') })
  try {
    await reads(first)
    await addDevice({ approver: first, added: second, group })
  } finally {
    await first.stop()
    await second.stop()
  }
}

/**
 * Before the app starts: the stand-in as a model of an API provider. A local model names only its own threads, so Mousse
 * never answers in a Group with one.
 */
function offerModel(providers = ['moonshotai']) {
  writeFileSync(join(desktop.data, 'pi-catalog-cache.json'), JSON.stringify({ version: 1, piVersion: '9.9.9', checkedAt: Date.now(), providers: Object.fromEntries(providers.map((provider) => [provider, [{
    id: model.model, name: 'Bench model', api: 'openai-completions', provider, baseUrl: model.url + '/v1', reasoning: false, input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_000, maxTokens: 1024
  }]])) }))
}

/** One entry for each provider: adding the same one again gives the entry that is there. */
async function connectModel(provider = 'moonshotai') {
  const instanceId = await desktop.js(`window.mousse.providers.instances.add({ driver: 'pi', config: { provider: ${JSON.stringify(provider)} } }).then((added) => window.mousse.providers.instances.setSecret(added.instanceId, 'made-up-key').then(() => added.instanceId))`)
  must(instanceId, 'the app added no provider for the model stand-in')
  const choices = await until('the loopback model is pickable for bots', 15_000, async () => {
    const res = await desktop.request('bots.model.choices', {})
    const entry = res?.providers?.find((p) => (p.instanceId ?? p.id) === instanceId)
    const chosen = entry?.models.find((m) => m.id === model.model)
    return chosen ? { instanceId, model: chosen.id } : undefined
  })
  return choices
}

/** Adds the person's bot of that name to the open channel through the app's sheet, for everyone to ask. Gives its ID there. */
async function addForEveryone(name) {
  if (!(await desktop.has('Add a bot'))) await desktop.click('Channel info')
  await desktop.click('Add a bot')
  await desktop.click('Add my bot')
  await desktop.click('Your bot')
  await press('option', name)
  await until('its choices are there', 20_000, async () => /Answer questions/.test(await dialog()) || undefined)
  await desktop.js(`document.querySelector('[role=radiogroup][aria-label="Answer questions"]').scrollIntoView({ block: 'center' })`)
  await press('radio', 'Everyone', '[role=radiogroup][aria-label="Answer questions"]')
  const outcome = await timedAdd(name)
  if (outcome !== 'closed') await desktop.click('Close')
  const added = (await desktop.request('groups.info', { groupId })).bots.filter((b) => b.name === name)
  must(added.length === 1, `expected 1 ${name}, saw ${added.length}`)
  return added[0].botId
}

function sealedCount(groupsFolder) {
  const dir = join(groupsFolder, 'responders')
  if (!existsSync(dir)) return 0
  return readdirSync(dir).filter((name) => /^[0-9a-f]{32}\.sealed$/.test(name)).length
}

function assertKeyringAccepted() {
  const lines = said.split('\n').filter((line) => /Could not start the admitted personal bot|a bot could not be saved|unprotected|storage_unavailable/.test(line))
  if (lines.length) throw new Failed(`keyring refusal in app log: ${lines[0].trim()}`)
}

async function runDefaultScenario() {
  const GROUP = 'Harbour Bakery'
  const BOT = 'Travel planner'
  const JO_Q1 = 'First allowed question about trains.'
  const SAM_Q = 'Sam is not allowed to ask.'
  const JO_Q_DOWN = 'Question while keyring is unavailable.'
  const JO_Q_BACK = 'Second allowed question after recovery.'
  let minaGroups, designId, pick

  await check('start server, keyring, loopback model and Group', async () => {
    await model.start()
    await keyring.start()
    await server.prepare()
    desktop = new Desktop({ home: place('mina'), log: log('app'), keyring })
    minaGroups = await desktop.makeProfile()
    offerModel()
    const keys = { mina: await server.keygen('mina.key'), jo: await server.keygen('jo.key'), sam: await server.keygen('sam.key') }
    const { group } = await server.makeGroup({ name: GROUP, owner: 'Mina', ownerKey: 'mina.key', member: 'Jo', memberPublicKey: keys.jo })
    await server.cli(server.data, 'mina.key', group, 'apply', await server.cli('op'), '2', 'member', 'Sam', keys.sam)
    for (const [who, to] of [['mina', minaGroups], ['mina', place('mina-2')], ['jo', place('jo')], ['sam', place('sam')]]) {
      server.provision(to, { profileId: id(), groups: [group], keys: { [group]: who + '.key' } })
    }
    await server.start()
    const mina = new NativeDevice({ binary: client, folder: minaGroups })
    try {
      await reads(mina)
      const info = await mina.group(GROUP)
      groupId = info.groupId
      const { members } = await mina.request('groups.info', { groupId })
      const member = (name) => members.find((m) => m.name === name).memberId
      ;({ channelId: designId } = await mina.request('groups.channels.create', { groupId, opId: id(), expectedRevision: info.revision, name: 'design', memberIds: [member('Mina'), member('Jo'), member('Sam')], botIds: [] }))
      botChannel = designId
      witness = { group: GROUP, who: 'jo' }
    } finally {
      await mina.stop()
    }
    await desktop.start()
    await desktop.enter()
    await desktop.openChannel(GROUP, 'design')
    await until('the app accepts the keyring and writes message-cache/key', 15_000, () => existsSync(join(minaGroups, 'message-cache', 'key')) || undefined)
    assertKeyringAccepted()
  }, { stops: true })

  await check('add personal bot through the real sheet and confirm keyring-backed responder start', async () => {
    pick = await connectModel()
    await desktop.request('bots.create', {
      look: { colour: 'teal', accessory: 'glasses' },
      name: BOT,
      description: 'Answers brief Group questions.',
      clientRequestId: id(),
      slots: { talk: pick }
    })
    await desktop.openChannel(GROUP, 'design')
    if (!(await desktop.has('Add a bot'))) await desktop.click('Channel info')
    await desktop.click('Add a bot')
    await desktop.click('Add my bot')
    await desktop.click('Your bot')
    await press('option', BOT)
    await until('its choices are there', 20_000, async () => /Answer questions/.test(await dialog()) || undefined)
    await desktop.js(`document.querySelector('[role=radiogroup][aria-label="Answer questions"]').scrollIntoView({ block: 'center' })`)
    await press('radio', 'Choose', '[role=radiogroup][aria-label="Answer questions"]')
    await desktop.click('Add a role or a person: Answer questions')
    await press('checkbox', 'Jo')
    await desktop.click('Add a role or a person: Answer questions')
    const outcome = await timedAdd(BOT)
    if (outcome !== 'closed') await desktop.click('Close')
    const info = await desktop.request('groups.info', { groupId })
    const added = info.bots.filter((b) => b.name === BOT)
    must(added.length === 1, `expected 1 ${BOT} in Group, saw ${added.length}`)
    botId = added[0].botId
    const joMemberId = info.members.find((m) => m.name === 'Jo')?.memberId
    const samMemberId = info.members.find((m) => m.name === 'Sam')?.memberId
    const rights = await desktop.request('groups.rights.read', { groupId, botId })
    const answer = rights.abilities?.find((a) => a.abilityId === 'answer')
    must(answer && answer.to?.some((target) => target.kind === 'person' && target.memberId === joMemberId), `expected Jo granted answer rights, saw ${JSON.stringify(answer)}`)
    must(!answer.to?.some((target) => target.kind === 'everyone' || (target.kind === 'person' && target.memberId === samMemberId)), `Sam must not be granted answer rights: ${JSON.stringify(answer)}`)
    await sleep(1500)
    assertKeyringAccepted()
    must(sealedCount(minaGroups) === 1, `expected 1 sealed responder file, saw ${sealedCount(minaGroups)}`)
    await picture('startup-added')
    return `sealed=1 outcome=${outcome}`
  }, { stops: true })

  await check('allowed member mention receives exactly one reply from the bot', async () => {
    const before = await as(GROUP, 'jo', ({ ask }) => ask('groups.open', { channelId: designId }))
    const priorReplies = before.messages.filter((m) => m.botId === botId).length
    model.resetStats()
    await as(GROUP, 'jo', ({ ask }) => ask('groups.send', { channelId: designId, clientMessageId: id(), text: `@${BOT} ${JO_Q1}`, mentions: [botId] }))
    const page = await until('the bot replies to Jo', 40_000, async () => {
      const now = await as(GROUP, 'jo', ({ ask }) => ask('groups.open', { channelId: designId }))
      return now.messages.filter((m) => m.botId === botId).length > priorReplies ? now : undefined
    })
    const replies = page.messages.filter((m) => m.botId === botId)
    must(replies.length === priorReplies + 1, `expected ${priorReplies + 1} bot replies, saw ${replies.length}`)
    must(replies.at(-1).text.includes('Bench reply:'), `unexpected reply text: ${replies.at(-1).text}`)
    await picture('startup-replied')
  }, { stops: true })

  await check('non-allowed member mention gets no reply', async () => {
    const beforeReplies = (await as(GROUP, 'jo', ({ ask }) => ask('groups.open', { channelId: designId }))).messages.filter((m) => m.botId === botId).length
    const beforeModel = model.stats.total
    await as(GROUP, 'sam', ({ ask }) => ask('groups.send', { channelId: designId, clientMessageId: id(), text: `@${BOT} ${SAM_Q}`, mentions: [botId] }))
    await sleep(5000)
    const afterReplies = (await as(GROUP, 'jo', ({ ask }) => ask('groups.open', { channelId: designId }))).messages.filter((m) => m.botId === botId).length
    must(afterReplies === beforeReplies, `Sam triggered ${afterReplies - beforeReplies} bot reply`)
    must(model.stats.total === beforeModel, `Sam triggered ${model.stats.total - beforeModel} model request(s)`)
  })

  // A bot's messages are its own, also for its owner, whose own messages count nowhere. Read from the sidebar alone, as
  // reading the channel in the owner's app would mark it read.
  await check("the bot's replies count as unread for its owner, who looks at another channel", async () => {
    const badge = () => desktop.js(`document.querySelector('.groups-tree section[aria-label="${GROUP}"] button[aria-label="Open #design"] small[aria-label$=" unread"]')?.textContent ?? ''`)
    const asks = async (question, replies) => {
      await desktop.openChannel(GROUP, 'design')
      await desktop.openChannel(GROUP, 'general')
      await until('nothing is unread in #design', 15_000, async () => (await badge()) === '' || undefined)
      const said = () => as(GROUP, 'jo', async ({ ask }) => (await ask('groups.open', { channelId: designId })).messages.filter((m) => m.botId === botId).length)
      const before = await said()
      await as(GROUP, 'jo', ({ ask }) => ask('groups.send', { channelId: designId, clientMessageId: id(), text: `@${BOT} ${question}`, mentions: [botId] }))
      await until(`${replies} replies to Jo`, 40_000, async () => (await said()) >= before + replies || undefined)
      await sleep(3000)
      must((await said()) === before + replies, `expected ${replies} replies, saw ${(await said()) - before}`)
      return badge()
    }
    const one = await asks('Which oven is free?', 1)
    await picture('unread-one-reply')
    const two = await asks(`Tell me in two messages ${TWO_MESSAGES}`, 2)
    await picture('unread-two-replies')
    const seen = `badge after one reply "${one}", after two "${two}"`
    must(one === '2' && two === '3', `${seen}, expected "2" and "3"`)
    return seen
  })

  // Of the whole channel: a page has only the newest messages, so a new reply can push an old one out and leave the count as it was.
  const botReplies = () => as(GROUP, 'jo', async ({ ask }) => {
    let { messages } = await ask('groups.open', { channelId: designId })
    const all = [...messages]
    while (messages.length && messages[0].sequence !== '1') {
      ;({ messages } = await ask('groups.history', { channelId: designId, before: messages[0].sequence }))
      all.push(...messages)
    }
    return all.filter((m) => m.botId === botId).length
  })
  let beforeDown = 0

  // The provider's key is sealed by the keyring, so Mousse does not start without one rather than run with half its settings.
  await check('without its keyring Mousse does not start, and the bot answers nothing', async () => {
    beforeDown = await botReplies()
    await desktop.stop()
    await keyring.stop()
    desktop = new Desktop({ home: place('mina'), log: log('app-no-keyring') })
    const outcome = await desktop.start().then(() => 'it started', (error) => error.message)
    must(outcome === 'the desktop service ended while starting', `expected a refused start, saw: ${outcome}`)
    await as(GROUP, 'jo', ({ ask }) => ask('groups.send', { channelId: designId, clientMessageId: id(), text: `@${BOT} ${JO_Q_DOWN}`, mentions: [botId] }))
    await sleep(5000)
    const after = await botReplies()
    must(after === beforeDown, `the bot replied ${after - beforeDown} time(s) while Mousse was off`)
  }, { stops: true })

  await check('with the keyring back the same bot answers a new question once, and not the one asked while Mousse was off', async () => {
    await desktop.stop()
    await keyring.start()
    desktop = new Desktop({ home: place('mina'), log: log('app-recovered'), keyring })
    // A restart is a new login, and nothing unread crosses it for a personal bot (`restoreOwner`). It saves the place it
    // goes on from, and only what is asked after that is answered.
    const kept = () => {
      const dir = join(minaGroups, 'responders')
      return Math.max(...readdirSync(dir).filter((name) => name.endsWith('.sealed')).map((name) => statSync(join(dir, name)).mtimeMs))
    }
    const keptBefore = kept()
    await desktop.start()
    await desktop.enterAgain()
    await until('the bot is back', 60_000, () => (kept() > keptBefore && Date.now() - kept() > 3000) || undefined)
    await as(GROUP, 'jo', ({ ask }) => ask('groups.send', { channelId: designId, clientMessageId: id(), text: `@${BOT} ${JO_Q_BACK}`, mentions: [botId] }))
    await until('the new question is answered', 45_000, async () => (await botReplies()) > beforeDown || undefined)
    await as(GROUP, 'sam', ({ ask }) => ask('groups.send', { channelId: designId, clientMessageId: id(), text: `@${BOT} ${SAM_Q}`, mentions: [botId] }))
    await sleep(5000)
    const total = await botReplies()
    must(total === beforeDown + 1, `expected 1 reply after recovery and none to Sam, saw ${total - beforeDown}`)
    must((await botSaid()).at(-1).includes(JO_Q_BACK), 'the reply is not to the new question')
    const info = await desktop.request('groups.info', { groupId })
    const bots = info.bots.filter((b) => b.name === BOT)
    must(bots.length === 1 && bots[0].botId === botId, `expected single original bot ${botId} after recovery, saw ${JSON.stringify(bots)}`)
    await desktop.openChannel(GROUP, 'design')
    await picture('startup-recovered')
  }, { stops: true })

  await check('the bot answers from an earlier message of its channel that did not mention it, and gets none of another channel', async () => {
    const before = await botReplies()
    model.resetStats()
    await as(GROUP, 'jo', async ({ ask, channel }) => {
      const send = (channelId, text, mentions = []) => ask('groups.send', { channelId, clientMessageId: id(), text, mentions })
      await send(channel('general'), 'The code of another channel is FIG-9020.')
      await send(designId, 'The delivery code is PLUM-4471.')
      await sleep(3000)
      must(!model.stats.total, 'a message without a mention started a bot')
      await send(designId, `@${BOT} ${CODE_QUESTION}`, [botId])
    })
    await until('the bot replies to Jo', 45_000, async () => (await botReplies()) > before || undefined)
    const said = (await botSaid()).at(-1)
    must(said === 'Jo wrote PLUM-4471', `the bot said ${JSON.stringify(said)}, the model got ${JSON.stringify(model.last.given)}`)
    must(!model.last.given.includes('FIG-9020'), 'the model got a message of another channel')
    await picture('earlier-message')
    return `"${said}"`
  })

  // Until the first answer the header says something else. Only the names of all who can read it prove the answer.
  await check('after the restart the channel header says who can read it', async () => {
    const start = Date.now()
    const took = () => `${Date.now() - start} ms`
    const header = () => desktop.js(`document.querySelector('.group-audience')?.innerText.trim() ?? ''`)
    const first = await header()
    const read = desktop.request('groups.audience', { groupId, channelId: designId }).then((reply) => `OK, ${reply.readers.length} readers`, (error) => 'refused: ' + error.message).then((said) => `${said}, after ${took()}`)
    const changed = await until('the header says who can read it', 15_000, async () => {
      const now = await header()
      return ['You', BOT, 'Jo', 'Sam'].every((name) => now.includes(name)) ? now : undefined
    }).then((now) => `"${now}" after ${took()}`, () => undefined)
    await picture('header-after-restart')
    const seen = `header at first "${first}", then ${changed ?? `"${await header()}" still after ${took()}`}; groups.audience ${await read}`
    must(changed, seen)
    return seen
  })

  const writes = ({ ask }, text, more = {}) => ask('groups.send', { channelId: designId, clientMessageId: id(), text, mentions: [], ...more })
  const asksBot = (jo, text, more = {}) => writes(jo, `@${BOT} ${text}`, { mentions: [botId], ...more })
  /** What the bot says in the channel, or in the replies to a message, after `question`. */
  const saysAfter = async ({ ask }, question, parentId) =>
    (await ask('groups.history', { channelId: designId, ...(parentId ? { parentId } : {}) })).messages.filter((m) => m.botId === botId && BigInt(m.sequence) > BigInt(question.sequence)).map((m) => m.text)

  await check('a question that is edited while the model answers it is read again and answered once, and an edit after that is told at the answer', async () => {
    const held = model.holdAnswersTo('Which hour is free?')
    await as(GROUP, 'jo', async (jo) => {
      const question = await asksBot(jo, 'Which hour is free?')
      const edit = async (text) => {
        const { messages: [{ version }] } = await jo.ask('groups.messages.get', { channelId: designId, messageIds: [question.messageId] })
        const { state } = await jo.ask('groups.messages.edit', { channelId: designId, messageId: question.messageId, opId: id(), createdAt: Date.now(), seen: version, text: `@${BOT} ${text}`, mentions: [botId] })
        must(state === 'saved', `the edit is ${state}`)
      }
      await until('the model has the question', 30_000, () => held.waiting.length === 1 || undefined)
      await edit('Which day is free?')
      await until('the question of now is answered', 45_000, async () => (await saysAfter(jo, question)).length || undefined)
      must(held.ended === 1, 'the model went on with the words of before')
      model.letGo()
      await edit('Which week is free?')
      await until('the app says so at the answer', 15_000, () => desktop.js(`document.querySelector('.group-row-note')?.innerText === 'Answered before the question was edited' || undefined`))
      await sleep(4000)
      const said = await saysAfter(jo, question)
      must(said.length === 1 && said[0].includes('Which day is free?'), `the bot said ${JSON.stringify(said)}`)
    })
    await picture('edited-question')
  })

  await check('a question in the replies to a message is answered there, by a bot that got that message and its replies', async () => {
    await as(GROUP, 'jo', async (jo) => {
      const parent = await writes(jo, 'We bake 40 loaves on Monday.')
      const { messageId: parentId } = parent
      await writes(jo, 'Make it 55.', { parentId })
      const question = await asksBot(jo, 'How many is it now?', { parentId })
      const [said] = await until('the bot answers in the replies', 45_000, async () => {
        const all = await saysAfter(jo, question, parentId)
        return all.length ? all : undefined
      })
      must(said.includes('How many is it now?'), `the bot said ${JSON.stringify(said)}`)
      must(['40 loaves', 'Make it 55.'].every((words) => model.last.given.includes(words)), `the model got ${JSON.stringify(model.last.given)}`)
      must(!(await saysAfter(jo, parent)).length, 'it answered in the channel too')
    })
  })

  await check('a question as long as the app sends one is answered, all of it read', async () => {
    await as(GROUP, 'jo', async (jo) => {
      const question = await asksBot(jo, 'flour, '.repeat(2300) + 'which oven?')
      await until('the bot answers', 45_000, async () => (await saysAfter(jo, question)).length || undefined)
      must(model.last.text.endsWith('which oven?') && model.last.text.length > 16_000, 'the model did not get all of it')
    })
  })

  await check('after the server is restored from a backup the bot answers what is asked then, once each', async () => {
    const asksTwo = (first, second) => as(GROUP, 'jo', async (jo) => {
      const out = []
      for (const text of [first, second]) {
        const question = await asksBot(jo, text)
        await until(`the bot answers "${text}"`, 45_000, async () => (await saysAfter(jo, question)).length || undefined)
        await sleep(1500)
        out.push(...await saysAfter(jo, question))
      }
      return { out, head: BigInt((await jo.ask('groups.history', { channelId: designId })).head) }
    })
    const backup = server.data + '-backup'
    await server.stop()
    cpSync(server.data, backup, { recursive: true })
    await server.start()
    const lost = await asksTwo('Which oven was lost?', 'Which tray was lost?')
    await server.stop()
    renameSync(server.data, server.data + '-lost')
    renameSync(backup, server.data)
    await server.start()
    model.resetStats()
    const { out, head } = await asksTwo('Which oven is left?', 'Which tray is left?')
    must(head <= lost.head, 'the numbers of the channel went on')
    must(out.length === 2 && model.stats.total === 2, `the model was asked ${model.stats.total} times, the bot said ${JSON.stringify(out)}`)
  })

  const OTHER = 'Oven helper'
  if (!asking.offered) console.log('skipped  a bot that asks another: the Groups client passes no such question on yet')
  else await check('a bot asks another by its tag: each answers once, and it ends when it comes back', async () => {
    await desktop.request('bots.create', { look: { colour: 'teal', accessory: 'glasses' }, name: OTHER, description: 'Knows the ovens.', clientRequestId: id(), slots: { talk: pick } })
    await desktop.openChannel(GROUP, 'design')
    asking.other = await addForEveryone(OTHER)
    await sleep(1500)
    const messages = () => as(GROUP, 'jo', async ({ ask }) => (await ask('groups.open', { channelId: designId })).messages)
    const last = (await messages()).at(-1).sequence
    const since = async () => (await messages()).filter((m) => BigInt(m.sequence) > BigInt(last) && m.botId).map((m) => [m.botId === botId ? BOT : OTHER, m.text])
    model.resetStats()
    await as(GROUP, 'jo', ({ ask }) => ask('groups.send', { channelId: designId, clientMessageId: id(), text: `@${BOT} ${ASK_TRIGGER}`, mentions: [botId] }))
    await until('both bots answer', 60_000, async () => (await since()).length >= 2 || undefined)
    await sleep(8000)
    const said = JSON.stringify(await since())
    must(said === JSON.stringify([[BOT, `Over to @${OTHER}`], [OTHER, `Back to @${BOT}`]]), `the bots said ${said}`)
    must(model.stats.total === 2, `the models were asked ${model.stats.total} times`)
    // A name alone, also one after an @, asks nobody.
    await as(GROUP, 'jo', ({ ask }) => ask('groups.send', { channelId: designId, clientMessageId: id(), text: `@${OTHER} is only named here`, mentions: [] }))
    await sleep(5000)
    must((await since()).length === 2 && model.stats.total === 2, 'a name alone started a bot')
    await picture('bot-asks-bot')
  })

  if (!asking.offered) console.log('skipped  a bot that asks 40 others: the Groups client passes no such question on yet')
  else await check('an answer that asks 40 bots is posted once, whole, after the server was away, and a plain one asks nobody', async () => {
    const names = Array.from({ length: 40 }, (_, i) => `Crowd ${i}`)
    await as(GROUP, 'jo', async ({ ask }) => {
      for (const name of names) crowd.push((await ask('groups.bots.register', { opId: id(), expectedRevision: (await ask('groups.info')).revision, name })).botId)
    })
    // The app only takes bots out of a channel. Mina, who made it, puts them in with a client of her own.
    await as(GROUP, 'mina-2', async ({ ask }) => {
      const { revision, members } = await ask('groups.info')
      const { botIds } = await ask('groups.channels.info', { channelId: designId })
      await ask('groups.channels.update', { channelId: designId, opId: id(), expectedRevision: revision, name: 'design', memberIds: members.map((m) => m.memberId), botIds: [...botIds, ...crowd] })
    })
    const there = (await desktop.request('groups.channels.info', { groupId, channelId: designId })).botIds
    must([botId, ...crowd].every((one) => there.includes(one)), `the channel has ${there.length} bots`)
    const page = () => as(GROUP, 'jo', async ({ ask }) => (await ask('groups.open', { channelId: designId })).messages)
    const last = (await page()).at(-1).sequence
    const answers = (messages) => messages.filter((m) => BigInt(m.sequence) > BigInt(last) && m.botId).map((m) => [m.botId, m.text, [...(m.mentions ?? [])].sort()])
    const expected = [[botId, 'First half.', []], [botId, 'Second half.', []], [botId, `All of you: ${names.map((name) => '@' + name).join(' ')}`, [...crowd].sort()]]
    const same = (found, wanted, where) => must(JSON.stringify(found) === JSON.stringify(wanted), `${where} has ${JSON.stringify(found.map(([, text, asked]) => ({ text, asked: asked.length })))}`)

    await as(GROUP, 'jo', ({ ask }) => ask('groups.send', { channelId: designId, clientMessageId: id(), text: `@${BOT} ${TWO_MESSAGES}`, mentions: [botId] }))
    await until('the plain answer', 45_000, async () => answers(await page()).length >= 2 || undefined)
    same(answers(await page()), expected.slice(0, 2), 'the channel')

    // The server goes once the answer is written and kept, before it is posted. Earlier than that the bot would rightly
    // stop: it answers nobody while it can't check who may ask.
    const kept = () => Math.max(...readdirSync(join(minaGroups, 'responders')).filter((name) => name.endsWith('.sealed')).map((name) => statSync(join(minaGroups, 'responders', name)).mtimeMs))
    model.resetStats()
    const held = model.holdAnswersTo(CROWD_TRIGGER)
    await as(GROUP, 'jo', ({ ask }) => ask('groups.send', { channelId: designId, clientMessageId: id(), text: `@${BOT} ${CROWD_TRIGGER}`, mentions: [botId] }))
    await until('the model has the question', 45_000, () => held.waiting.length || undefined)
    await sleep(1000)
    const before = kept()
    model.letGo()
    await until('the answer is kept', 10_000, () => kept() > before || undefined, 5)
    await server.stop()
    await sleep(5000)
    await server.start()
    must(answers(await page()).length === 2, 'the answer was posted before the server went, so nothing was interrupted')
    await until('the answer to 40 bots', 90_000, async () => answers(await page()).length >= 3 || undefined)
    await sleep(8000)
    same(answers(await page()), expected, 'the channel for Jo')
    same(answers((await desktop.request('groups.open', { groupId, channelId: designId })).messages), expected, "the owner's app")
    await picture('bot-asks-40')
    return `the model was asked ${model.stats.total} time(s)`
  })

  if (!clientFiles) return console.log('skipped  files that people send with a question: the Groups client carries none yet')
  const FILES = [['oven.png', 'image/png', PIXEL], ['ovens.txt', 'text/plain', Buffer.from(OVENS)]]
  const asksWithFiles = (who, words) => as(GROUP, who, async ({ ask, upload }) => ask('groups.send', {
    channelId: designId, clientMessageId: id(), text: `@${BOT} ${words}`, mentions: [botId], files: await upload(designId, FILES)
  }))

  await check('the picture and the text file of a member who may ask reach the model, the picture byte for byte', async () => {
    const before = await botReplies()
    model.resetStats()
    await asksWithFiles('jo', 'What is on these?')
    await until('the bot replies to Jo', 45_000, async () => (await botReplies()) > before || undefined)
    const { text, pictures } = model.last
    must(model.stats.total === 1 && model.stats.engine === 0, `expected one question without tools, saw ${JSON.stringify(model.stats)}`)
    must(text.includes('What is on these?') && text.includes(OVENS), `the model got the words ${JSON.stringify(text)}`)
    must(pictures.length === 1 && pictures[0] === 'image/png ' + PIXEL.toString('base64'), `the model got the pictures ${JSON.stringify(pictures)}`)
    return `${pictures.length} picture of ${PIXEL.length} bytes and the text file`
  })

  await check('the same files of a member who may not ask reach no model', async () => {
    const before = await botReplies()
    model.resetStats()
    await asksWithFiles('sam', 'What is on these?')
    await sleep(8000)
    must(!model.stats.total, `Sam's files made ${model.stats.total} model request(s)`)
    must((await botReplies()) === before, 'the bot replied to Sam')
  })

  // Last, as the bot has no channel after it. The files are read by then: to take the bot out in the middle of a read,
  // the owner's own connection would have to wait and pass the change on at once (tests/mms/groups/groupResponders.test.ts).
  await check('a bot taken out of the channel while its model answers a question with files posts nothing', async () => {
    const words = 'Tell me about both.'
    const before = await botReplies()
    model.resetStats()
    const held = model.holdAnswersTo(words)
    await asksWithFiles('jo', words)
    await until('the model has the question', 45_000, () => held.waiting.length || undefined)
    must(model.last.text.includes(OVENS) && model.last.pictures.length === 1, 'the held question has not both files')
    const { revision, members } = await desktop.request('groups.info', { groupId })
    await desktop.request('groups.channels.update', { groupId, channelId: designId, opId: id(), expectedRevision: revision, name: 'design', memberIds: members.map((m) => m.memberId), botIds: [] })
    const stopped = await until('the bot stops asking', 15_000, () => held.ended || undefined).then(() => true, () => false)
    model.letGo()
    await sleep(8000)
    const { botIds } = await desktop.request('groups.channels.info', { groupId, channelId: designId })
    must(!botIds.length, 'the bot is still in the channel')
    must((await botReplies()) === before, 'the answer was posted')
    must(stopped, 'nothing was posted, but the bot went on waiting for its model')
    must(model.stats.total === 1, `the model was asked ${model.stats.total} times`)
    await picture('files-bot-taken-out')
  })
}

async function runSplitReplyScenario() {
  const GROUP = 'Solo Notes'
  const BOT = 'Solo helper'
  const toolLog = place('mcp-calls.jsonl')
  let minaGroups, generalId, mousseBotId, priorPrivateSeq = 0

  await check('start solo Group with local MCP tool and streaming loopback model', async () => {
    await model.start()
    await keyring.start()
    await server.prepare()
    desktop = new Desktop({ home: place('mina'), log: log('app'), keyring })
    minaGroups = await desktop.makeProfile()
    offerModel()
    await server.keygen('mina.key')
    const [group] = (await server.cli(server.data, 'mina.key', 'create', await server.cli('op'), GROUP, 'Mina')).split(' ')
    must(/^[0-9a-f]{32}$/.test(group), `server CLI gave no Group id: ${group}`)
    server.provision(minaGroups, { profileId: id(), groups: [group], keys: { [group]: 'mina.key' } })
    await server.start()
    const mina = new NativeDevice({ binary: client, folder: minaGroups })
    try {
      await reads(mina)
      const info = await mina.group(GROUP)
      groupId = info.groupId
      generalId = info.channels.find((c) => c.name === 'general').channelId
      botChannel = generalId
    } finally {
      await mina.stop()
    }
    await desktop.start()
    await desktop.enter()
    await desktop.openChannel(GROUP, 'general')
    await until('the app accepts the keyring and writes message-cache/key', 15_000, () => existsSync(join(minaGroups, 'message-cache', 'key')) || undefined)
    assertKeyringAccepted()
    const added = await desktop.request('mcp.create', {
      name: 'bench-note',
      scope: 'global',
      transport: 'stdio',
      command: process.execPath,
      args: [join(root, 'scripts/groups-bench/bench-mcp.mjs'), toolLog],
      enable: true
    })
    const tools = await desktop.js(`window.mousse.mcp.listTools(${JSON.stringify(added.server.id)})`)
    must(tools.some((tool) => JSON.stringify(tool).includes('bench_note')), `the local MCP server offers no bench_note: ${JSON.stringify(tools).slice(0, 300)}`)
  }, { stops: true })

  await check('owner asks in solo Group: one tool call, two split replies, nothing in private chat', async () => {
    const pick = await connectModel()
    const created = await desktop.request('bots.create', {
      look: { colour: 'teal', accessory: 'glasses' },
      name: BOT,
      description: 'Uses bench_note and answers briefly.',
      clientRequestId: id(),
      slots: { talk: pick }
    })
    mousseBotId = created.bot.id
    const detail = await desktop.request('bots.get', { botId: mousseBotId })
    for (const perm of detail.permissions ?? []) {
      if (perm.enabled === false && (/bench[-_]note/.test(perm.id ?? '') || /bench[-_]note/.test(perm.title ?? ''))) {
        await desktop.request('bots.permissions.set', { botId: mousseBotId, permissionId: perm.id, enabled: true })
      }
    }
    // bots.create posts the bot's first message in the background; wait for it before recording priorPrivateSeq.
    const beforePrivate = await until('the bot posts its first private message', 30_000, async () => {
      const list = await desktop.request('bots.chat.list', { botId: mousseBotId, limit: 50 })
      return list?.messages?.some((m) => m.author === 'bot') ? list : undefined
    })
    priorPrivateSeq = (beforePrivate.messages ?? []).reduce((max, m) => Math.max(max, m.seq ?? 0), 0)

    botId = await addForEveryone(BOT)
    await sleep(1500)
    assertKeyringAccepted()

    const asked = `please save a note and reply ${SPLIT_TRIGGER}`
    // Without a Groups client that carries files the rest is checked all the same, and the line says which it was.
    const files = clientFiles
    await until(`the app says ${files ? 'that files can' : "that no file can"} be sent`, 15_000, async () => (await desktop.request('groups.files.offered', { groupId })).offered === files || undefined)
    if (files) {
      writeFileSync(place('ovens.txt'), OVENS)
      const { result } = await until('files can be attached', 20_000, async () => {
        const found = await desktop.send('Runtime.evaluate', { expression: `document.querySelector('.group-input-area input[type=file]')` })
        return found.result.objectId ? found : undefined
      })
      await desktop.send('DOM.setFileInputFiles', { files: [place('ovens.txt')], objectId: result.objectId })
      await until('the file is in the box', 20_000, async () => (await desktop.js(`(() => { const box = document.querySelector('.group-input-area .composer-attachments')?.innerText ?? ''; return box.includes('ovens.txt') && !box.includes('Adding') })()`)) || undefined)
    }
    await desktop.click('Message #general')
    await desktop.send('Input.insertText', { text: '@Solo' })
    await until('the bot is suggested', 10_000, async () => (await desktop.js(`document.querySelector('.composer-command-suggestions')?.innerText.includes(${JSON.stringify(BOT)})`)) || undefined)
    await desktop.press('Enter', 13)
    await until('the bot is picked', 5000, async () => (await desktop.js(`document.querySelector('.group-input-area textarea').value.trim() === ${JSON.stringify('@' + BOT)}`)) || undefined)
    await desktop.send('Input.insertText', { text: ' ' + asked })
    await desktop.press('Enter', 13)
    const page = await until('two split replies appear in #general', 60_000, async () => {
      const now = await desktop.request('groups.open', { groupId, channelId: generalId })
      return now.messages.filter((m) => m.botId === botId).length >= 2 ? now : undefined
    })
    const botMessages = page.messages.filter((m) => m.botId === botId)
    const replies = botMessages.map((m) => m.text.trim())
    must(JSON.stringify(replies) === JSON.stringify(['one', 'two']), `expected ["one","two"], saw ${JSON.stringify(replies)}`)
    const question = page.messages.find((m) => !m.botId && m.text.includes(asked))
    must(question, 'the question is not there')
    if (files) must(question.files?.length === 1, `the question has no file: ${JSON.stringify(question)}`)
    if (files) must(model.asked?.includes(OVENS), `the model did not get what the file says: ${JSON.stringify(model.asked)}`)
    const questionId = question.messageId
    if ( botMessages.some((m) => m.replyTo !== undefined)) {
      for (const reply of botMessages) {
        must(reply.replyTo === questionId, `expected replyTo ${questionId}, saw ${String(reply.replyTo)}`)
      }
    }
    const toolCalls = existsSync(toolLog) ? readFileSync(toolLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []
    must(toolCalls.length === 1, `expected exactly 1 bench_note tool call, saw ${toolCalls.length}`)
    const afterPrivate = await desktop.request('bots.chat.list', { botId: mousseBotId, limit: 50 })
    const allPrivate = afterPrivate?.messages ?? []
    const leaked = allPrivate.filter((m) => (m.seq ?? 0) > priorPrivateSeq)
    must(!leaked.length, `expected nothing new in bot private chat, saw ${leaked.length} message(s)`)
    const leakedText = allPrivate.filter((m) => ['one', 'two'].includes((m.text ?? '').trim()) || (m.text ?? '').includes(SPLIT_TRIGGER) || (m.text ?? '').includes(OVENS))
    must(!leakedText.length, `expected no Group text in bot private chat, saw ${leakedText.length} match(es)`)
    await until('the window shows the second message', 15_000, async () => (await desktop.js(`[...document.querySelectorAll('.group-message-text')].some((x) => x.innerText.trim() === 'two')`)) || undefined)
    await picture('split-reply')
    return files ? 'with a file' : 'without a file: the Groups client takes none yet'
  }, { stops: true })

  await check("a tool that asks first waits on a card in the owner's own chat, runs once on Send, and tells the Group nothing", async () => {
    const calls = () => readFileSync(toolLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((one) => one.tool === 'bench_send')
    const inGroup = async () => (await botSaid()).length
    const before = await inGroup()
    await desktop.request('groups.send', { groupId, channelId: generalId, clientMessageId: id(), text: `@${BOT} please send it ${SEND_TRIGGER}`, mentions: [botId] })
    await until('the bot says in the Group that it waits', 60_000, async () => (await inGroup()) > before || undefined)
    must((await botSaid()).at(-1).trim() === WAITS, `the bot said ${JSON.stringify((await botSaid()).at(-1))}`)
    must(!calls().length, 'the tool ran before Send')
    const row = `[...document.querySelectorAll('.bot-row')].find((x) => x.innerText.includes(${JSON.stringify(BOT)}) && x.checkVisibility())`
    await until('the bot is listed', 20_000, async () => (await desktop.js(`!!${row}`)) || undefined)
    await desktop.js(`${row}.click()`)
    const card = await until('the card is in the private chat', 20_000, async () => (await desktop.js(`[...document.querySelectorAll('.bot-action-card')].map((x) => x.innerText).find((x) => x.includes('You asked in') && x.includes(${JSON.stringify(SENT_NOTE)}))`)) || undefined)
    must(card.includes(`${GROUP} · #general`), `the card does not name the Group: ${card}`)
    await picture('group-card-open')
    const seqs = async () => (await desktop.request('bots.chat.list', { botId: mousseBotId, limit: 50 })).messages.map((m) => m.seq ?? 0)
    const last = Math.max(...await seqs())
    await desktop.click('Send', 20_000, '.bot-action-card')
    await until('the tool ran', 30_000, () => calls().length || undefined)
    await until('its result is told in the private chat', 60_000, async () => (await seqs()).some((seq) => seq > last) || undefined)
    await sleep(5000)
    must(calls().length === 1 && calls()[0].note === SENT_NOTE, `expected one exact call, saw ${JSON.stringify(calls())}`)
    must((await inGroup()) === before + 1, `the Group got ${(await inGroup()) - before} messages, expected 1`)
    await picture('group-card-sent')
  })
}

async function runGroupSetupScenario() {
  const GROUP = 'Harbour Bakery'
  const [LEAD, DESIGN, SITE] = ['Nova', 'Iris', 'Otto']
  const CHANNELS = ['leadership', 'design-team', 'new-website']
  const bots = {}
  let minaGroups, siteEntry, before

  /** What the server has, read by another device of the owner that has no app: names, IDs and which bot is where. */
  const onServer = () => as(GROUP, 'mina-2', async ({ ask, group }) => {
    const info = await ask('groups.info')
    const channels = []
    for (const { channelId, name } of info.channels) {
      if (!CHANNELS.includes(name)) continue
      const { botIds, memberIds } = await ask('groups.channels.info', { channelId })
      channels.push({ channelId, name, bots: botIds.map((one) => info.bots.find((bot) => bot.botId === one)?.name), people: memberIds.length })
    }
    return { groupId: group.groupId, all: info.channels.length, channels: channels.sort((a, b) => CHANNELS.indexOf(a.name) - CHANNELS.indexOf(b.name)), bots: info.bots.map(({ botId, name }) => ({ botId, name })) }
  })
  const setup = async () => (await desktop.request('groups.setup.list', { mousseBotId: bots[LEAD] })).setups[0]
  const told = (one) => JSON.stringify(one && { state: one.state, steps: one.steps.map(({ id, state, reason }) => [id, state, reason]) })
  const card = () => desktop.js(`document.querySelector('.group-setup-card')?.innerText.replace(/\\n+/g, ' / ') ?? ''`)
  const openChat = async () => {
    const row = `[...document.querySelectorAll('.bot-row')].find((x) => x.innerText.includes(${JSON.stringify(LEAD)}) && x.checkVisibility())`
    await until('the bot is listed', 30_000, async () => (await desktop.js(`!!${row}`)) || undefined)
    await desktop.js(`${row}.click()`)
  }
  /** Until the app itself says whether that bot can answer in the Group. */
  const canAnswer = (name, yes) => until(`the app says that ${name} ${yes ? 'can' : "can't"} answer in Groups`, 45_000, async () => {
    const one = (await desktop.request('groups.personal.list', { groupId })).bots.find((bot) => bot.mousseBotId === bots[name])
    return one && (one.answers !== false) === yes ? true : undefined
  })
  const enable = (instanceId, on) => desktop.js(`window.mousse.providers.instances.setEnabled(${JSON.stringify(instanceId)}, ${on}).then(() => true)`)

  await check("start the server, the owner's app and three bots, one of them on a model entry of its own", async () => {
    await model.start()
    await keyring.start()
    await server.prepare()
    desktop = new Desktop({ home: place('mina'), log: log('app'), keyring })
    minaGroups = await desktop.makeProfile()
    offerModel(['moonshotai', 'moonshotai-cn'])
    const keys = { mina: await server.keygen('mina.key'), jo: await server.keygen('jo.key') }
    const { group } = await server.makeGroup({ name: GROUP, owner: 'Mina', ownerKey: 'mina.key', member: 'Jo', memberPublicKey: keys.jo })
    for (const [who, to] of [['mina', minaGroups], ['jo', place('jo')]])
      server.provision(to, { profileId: id(), groups: [group], keys: { [group]: who + '.key' } })
    await server.start()
    await secondDevice(GROUP, minaGroups)
    await desktop.start()
    await desktop.enter()
    await desktop.openChannel(GROUP, 'general')
    before = await onServer()
    groupId = (await desktop.request('groups.list', {})).groups.find((one) => one.name === GROUP).groupId
    await until('the app accepts the keyring and writes message-cache/key', 15_000, () => existsSync(join(minaGroups, 'message-cache', 'key')) || undefined)
    assertKeyringAccepted()
    const pick = await connectModel()
    const own = await connectModel('moonshotai-cn')
    must(own.instanceId !== pick.instanceId, 'both model entries are the same one')
    siteEntry = own.instanceId
    for (const [name, description, talk] of [[LEAD, 'Leads the bakery.', pick], [DESIGN, 'Does the design.', pick], [SITE, 'Builds the website.', own]]) {
      const { bot } = await desktop.request('bots.create', { look: { colour: 'teal', accessory: 'glasses' }, name, description, clientRequestId: id(), slots: { talk } })
      bots[name] = bot.id
    }
    await until('the bot posts its first private message', 45_000, async () => (await desktop.request('bots.chat.list', { botId: bots[LEAD], limit: 20 })).messages.some((m) => m.author === 'bot') || undefined)
  }, { stops: true })

  await check('a bot proposes the whole plan with its own tool, and nothing is made by that', async () => {
    model.calls[0].toolArgs = { tool: 'group_setup_propose', arguments: {
      group: { groupId },
      channels: [{ key: 'lead', name: CHANNELS[0] }, { key: 'design', name: CHANNELS[1] }, { key: 'site', name: CHANNELS[2] }],
      bots: [
        { key: 'lead', mousseBotId: bots[LEAD], channel: 'lead', about: 'Runs the bakery.' },
        { key: 'design', mousseBotId: bots[DESIGN], channel: 'design', about: 'Looks after everything people see.' },
        { key: 'site', mousseBotId: bots[SITE], channel: 'site', about: 'Builds the new website.' }
      ]
    } }
    await openChat()
    await desktop.request('bots.chat.send', { botId: bots[LEAD], text: `Please set up our Group. ${SETUP_TRIGGER}`, clientRequestId: id() })
    const one = await until('the plan waits for its owner', 60_000, async () => (await setup()) ?? undefined).catch((error) => {
      throw new Failed(`${error.message}; the tool answered ${setupSaid}; the model was offered ${JSON.stringify(model.offered ?? [])}`)
    })
    must(one.state === 'proposed', `the setup is ${told(one)}`)
    const words = await until('the card is in the chat', 20_000, async () => (await card()) || undefined)
    for (const part of [GROUP, ...CHANNELS, LEAD, DESIGN, SITE]) must(words.includes(part), `the card does not say "${part}": ${words}`)
    must(JSON.stringify(await onServer()) === JSON.stringify(before), 'a proposal changed the Group')
    // It comes in with a fade.
    await sleep(600)
    await picture('setup-1-card')
  }, { stops: true })

  await check("without the system's confirmation nothing is made", async () => {
    await desktop.disarmConsent()
    await desktop.click('Allow once')
    await until('the card says that it was not confirmed', 20_000, async () => /Not confirmed/.test(await card()) || undefined)
    must((await setup()).state === 'proposed', `the setup is ${told(await setup())}`)
    must(JSON.stringify(await onServer()) === JSON.stringify(before), 'an answer that was not confirmed changed the Group')
  }, { stops: true })

  let half
  await check('agreed to, it stops at the bot whose model can not answer, says why, and keeps what it made', async () => {
    await enable(siteEntry, false)
    await canAnswer(SITE, false)
    await desktop.armConsent()
    await desktop.click('Allow once')
    const one = await until('the setup stops', 90_000, async () => { const now = await setup(); return now.state === 'stopped' ? now : undefined }).catch(async (error) => {
      throw new Failed(`${error.message}; it is ${told(await setup())}`)
    })
    const at = one.steps.find(({ state }) => state === 'refused')
    must(at?.id === 'bot:site' && at.reason === 'bot_cannot_answer', `it stopped with ${told(one)}`)
    half = await onServer()
    must(half.all === before.all + 3 && JSON.stringify(half.channels.map(({ name, bots }) => [name, bots])) === JSON.stringify([[CHANNELS[0], [LEAD]], [CHANNELS[1], [DESIGN]], [CHANNELS[2], []]]), `the server has ${JSON.stringify(half)}`)
    must(half.channels.every(({ people }) => people === 1), 'somebody but the owner was let into a new channel')
    await until('the card says why', 15_000, async () => /model can’t answer in Groups/.test(await card()) || undefined)
    must(await desktop.has('Try again'), 'the card offers no Try again')
    await desktop.js(`document.querySelector('.group-setup-steps').scrollIntoView({ block: 'start' })`)
    await picture('setup-3-stopped')
  }, { stops: true })

  await check('tried again while the server is away, it waits, and goes on by itself after Mousse restarted, making nothing twice', async () => {
    await enable(siteEntry, true)
    await canAnswer(SITE, true)
    await server.stop()
    await desktop.armConsent()
    await desktop.click('Try again')
    const waits = await until('the setup is under way without its server', 45_000, async () => { const now = await setup(); return now.state === 'running' && now.steps.some(({ state }) => state === 'uncertain' || state === 'running') ? now : undefined })
    await until('the card shows how far it came', 15_000, async () => /Setting up|isn’t finished yet/.test(await card()) || undefined)
    await picture('setup-4-under-way')
    must(waits.steps.filter(({ state }) => state === 'done').length === 5, `it is ${told(waits)}`)
    await desktop.stop()
    await server.start()
    desktop = new Desktop({ home: place('mina'), log: log('app-again'), keyring })
    await desktop.start()
    await desktop.enterAgain()
    const one = await until('the setup is done', 120_000, async () => { const now = await setup(); return now.state === 'done' ? now : undefined }).catch(async (error) => {
      throw new Failed(`${error.message}; it is ${told(await setup())}`)
    })
    must(one.steps.every(({ state }) => state === 'done'), `it is ${told(one)}`)
    const whole = await onServer()
    must(JSON.stringify(whole.channels.map(({ name, bots }) => [name, bots])) === JSON.stringify([[CHANNELS[0], [LEAD]], [CHANNELS[1], [DESIGN]], [CHANNELS[2], [SITE]]]), `the server has ${JSON.stringify(whole)}`)
    must(whole.all === half.all && JSON.stringify(whole.channels.map(({ channelId }) => channelId)) === JSON.stringify(half.channels.map(({ channelId }) => channelId)), 'a channel was made twice, or anew')
    must(whole.bots.length === half.bots.length + 1 && half.bots.every(({ botId }) => whole.bots.some((bot) => bot.botId === botId)), `a bot was added twice, or anew: ${JSON.stringify(whole.bots)}`)
    assertKeyringAccepted()
  }, { stops: true })

  console.log('not checked here: making a new Group in a setup goes through Mousse Plus, which this run never reaches. Only tests/mms/groups/groupSetups.test.ts covers it.')
}

async function runGuardedReadsScenario() {
  const GROUP = 'Harbour Bakery'
  const LEAD = 'Nova'
  const [HOME, OTHER] = ['leadership', 'design-team']
  const [BEFORE, ALLOWED, AGAIN, JOINED] = [1101, 2202, 3303, 4404].map((n) => `PLUM-${n}`)
  let lead, home, other

  const setup = async () => (await desktop.request('groups.setup.list', { mousseBotId: lead })).setups[0]
  const told = (one) => JSON.stringify(one && { state: one.state, lines: one.lines, steps: one.steps.map(({ id, state, reason }) => [id, state, reason]) })
  /** The bot calls its own tool with this plan. Gives what the tool said. */
  const propose = async (plan) => {
    setupSaid = undefined
    model.calls[0].toolArgs = { tool: 'group_setup_propose', arguments: { group: { groupId }, ...plan } }
    await desktop.request('bots.chat.send', { botId: lead, text: `Please change our Group. ${SETUP_TRIGGER}`, clientRequestId: id() })
    return until('the tool answers', 60_000, () => setupSaid).catch((error) => {
      throw new Failed(`${error.message}; the model was offered ${JSON.stringify(model.offered ?? [])}`)
    })
  }
  const allow = async () => {
    await desktop.armConsent()
    await desktop.click('Allow once')
    await until('the setup is done', 90_000, async () => (await setup()).state === 'done' || undefined).catch(async (error) => {
      throw new Failed(`${error.message}; it is ${told(await setup())}`)
    })
  }
  const write = (channelId, text, mentions = []) => desktop.request('groups.send', { groupId, channelId, clientMessageId: id(), text, mentions })
  /** The owner writes a code in the other channel, and asks the bot in its own. Gives its answer. */
  const codesAfter = async (code) => {
    await write(other, `The new code is ${code}.`)
    const before = (await botSaid()).length
    await write(home, `@${LEAD} ${CODES_QUESTION}`, [botId])
    const said = await until('the bot answers', 60_000, async () => { const now = await botSaid(); return now.length > before ? now : undefined })
    must(said.length === before + 1, `one question got ${said.length - before} answers: ${JSON.stringify(said)}`)
    return said.at(-1)
  }
  const channelInfo = async (words, shot) => {
    await desktop.openChannel(GROUP, 'general')
    await desktop.openChannel(GROUP, HOME)
    if (!(await desktop.has('Add a bot'))) await desktop.click('Channel info')
    await until(`Channel info says "${words}"`, 30_000, async () => (await desktop.js(`document.body.innerText.includes(${JSON.stringify(words)})`)) || undefined)
    await sleep(300)
    await picture(shot)
  }

  await check("start the server, the owner's app and a bot", async () => {
    await model.start()
    await keyring.start()
    await server.prepare()
    desktop = new Desktop({ home: place('mina'), log: log('app'), keyring })
    const minaGroups = await desktop.makeProfile()
    offerModel()
    const keys = { mina: await server.keygen('mina.key'), jo: await server.keygen('jo.key') }
    const { group } = await server.makeGroup({ name: GROUP, owner: 'Mina', ownerKey: 'mina.key', member: 'Jo', memberPublicKey: keys.jo })
    for (const [who, to] of [['mina', minaGroups], ['jo', place('jo')]])
      server.provision(to, { profileId: id(), groups: [group], keys: { [group]: who + '.key' } })
    await server.start()
    await secondDevice(GROUP, minaGroups)
    must(clientGuards, 'the Groups client of this app can not hold an answer to its readers')
    await desktop.start()
    await desktop.enter()
    await desktop.openChannel(GROUP, 'general')
    groupId = (await desktop.request('groups.list', {})).groups.find((one) => one.name === GROUP).groupId
    await until('the app accepts the keyring and writes message-cache/key', 15_000, () => existsSync(join(minaGroups, 'message-cache', 'key')) || undefined)
    const { bot } = await desktop.request('bots.create', { look: { colour: 'teal', accessory: 'glasses' }, name: LEAD, description: 'Leads the bakery.', clientRequestId: id(), slots: { talk: await connectModel() } })
    lead = bot.id
    await until('the bot posts its first private message', 45_000, async () => (await desktop.request('bots.chat.list', { botId: lead, limit: 20 })).messages.some((m) => m.author === 'bot') || undefined)
    const row = `[...document.querySelectorAll('.bot-row')].find((x) => x.innerText.includes(${JSON.stringify(LEAD)}) && x.checkVisibility())`
    await until('the bot is listed', 30_000, async () => (await desktop.js(`!!${row}`)) || undefined)
    await desktop.js(`${row}.click()`)
  }, { stops: true })

  const made = { channels: [{ key: 'home', name: HOME }, { key: 'other', name: OTHER }], bots: [{ key: 'lead', channel: 'home', about: 'Runs the bakery.' }] }
  const reading = { access: { reads: [{ bot: 'lead', channels: ['other'] }] } }
  await check('a bot that was set up reads only its own channel, also where the server could hold its answers', async () => {
    made.bots[0].mousseBotId = lead
    const answer = await propose(made)
    await until('the card is there', 20_000, async () => (await setup())?.state === 'proposed' || undefined).catch((error) => { throw new Failed(`${error.message}; the tool answered ${answer}`) })
    await allow()
    const info = await desktop.request('groups.info', { groupId })
    ;[home, other] = [HOME, OTHER].map((name) => info.channels.find((channel) => channel.name === name).channelId)
    botId = info.bots.find((one) => one.name === LEAD).botId
    botChannel = home
    const said = await codesAfter(BEFORE)
    must(!/PLUM/.test(said), `it read the other channel without a yes: ${said}`)
    return said
  }, { stops: true })

  await check("with its owner's yes the bot reads the other channel, and the server takes its answer", async () => {
    const answer = await propose({ channels: [{ key: 'home', name: HOME, channelId: home }, { key: 'other', name: OTHER, channelId: other }], bots: [{ key: 'lead', mousseBotId: lead, channel: 'home', about: 'Runs the bakery.' }], sections: reading })
    const one = await until('the card is there', 20_000, async () => { const now = await setup(); return now?.state === 'proposed' ? now : undefined }).catch((error) => { throw new Failed(`${error.message}; the tool answered ${answer}`) })
    must(JSON.stringify(one.lines).includes(`can read #${OTHER}`), `the card is ${told(one)}`)
    await sleep(600)
    await picture('reads-1-card')
    await allow()
    const said = await codesAfter(ALLOWED)
    must([BEFORE, ALLOWED].every((code) => said.includes(code)), `it said ${said}`)
    await channelInfo(`Reads #${OTHER}`, 'reads-2-channel-info')
    return said
  }, { stops: true })

  await check('once the server is back after it was away, it reads with the yes it has', async () => {
    await server.stop()
    await sleep(2000)
    await server.start()
    await until('the Group answers again', 120_000, () => desktop.request('groups.info', { groupId }).then(() => true, () => undefined))
    const said = await codesAfter(AGAIN)
    must(said.includes(AGAIN), `it said ${said}`)
  })

  await check('somebody who joins while the bot answers never gets what they could not read', async () => {
    await write(other, `The new code is ${JOINED}.`)
    const held = model.holdAnswersTo(HELD_QUESTION)
    await write(home, `@${LEAD} ${HELD_QUESTION}`, [botId])
    await until('the model has the question', 60_000, () => held.waiting.length || undefined)
    must(model.last.given.includes(JOINED), 'the bot did not read the other channel for this question')
    await as(GROUP, 'mina-2', async ({ ask }) => {
      const { revision, members } = await ask('groups.info')
      const { botIds } = await ask('groups.channels.info', { channelId: home })
      await ask('groups.channels.update', { channelId: home, opId: id(), expectedRevision: revision, name: HOME, memberIds: members.map((m) => m.memberId), botIds })
    })
    model.letGo()
    await sleep(15_000)
    const all = await as(GROUP, 'jo', ({ ask }) => wholeChannel(ask, home))
    must(!all.some((m) => m.text.includes(JOINED)), 'the new reader got the code of a channel they can not read')
    return `the bot wrote ${all.filter((m) => m.botId).length} messages there in all`
  })
}

async function runSchedulesScenario() {
  const GROUP = 'Harbour Bakery'
  const BOT = 'Travel planner'
  const [FIRES, CLOSED, PAUSED] = SCHEDULED
  /** How often the app looks for what is due (`TICKER_INTERVAL_MS`), and time to post it. */
  const LOOKS_MS = 60_000 + 30_000
  const OPENS_MS = 60_000
  let minaGroups, spot, opened

  const iso = (ms) => new Date(ms).toISOString()
  /** The next full minute that is at least a minute away, as the app's own form gives it. */
  const soon = () => {
    const due = Math.ceil((Date.now() + 60_000) / 60_000) * 60_000
    return { due, when: { days: [0, 1, 2, 3, 4, 5, 6], time: iso(due).slice(11, 16), timeZone: 'UTC' } }
  }
  const listed = async () => {
    const { groupId: group, channelId, memberId } = spot
    const { schedules } = await desktop.request('groups.schedules.list', { groupId: group, channelId, memberId })
    must(schedules.length === 1, `the app lists ${schedules.length} schedules`)
    return schedules[0]
  }
  /** Makes the schedule, or gives the one there is other words and another time, with the request the window sends. */
  const set = async (text) => {
    const old = opened && await listed()
    const { due, when } = soon()
    await desktop.request('groups.schedules.save', { ...spot, opId: id(), botId, text, when, ...(old ? { change: { id: old.id, revision: old.revision } } : {}) })
    opened = true
    const now = await listed()
    must(now.text === text && !now.paused && now.nextAt === iso(due), `the app lists ${JSON.stringify(now)}, expected it next at ${iso(due)}`)
    return due
  }
  /** The whole channel as the server gives it to another device of the owner, which has no app. */
  const onServer = () => as(GROUP, 'mina-2', async ({ ask, channel }) => {
    const channelId = channel('general')
    const { myMemberId } = await ask('groups.info')
    return { myMemberId, all: await wholeChannel(ask, channelId) }
  })
  /** What people posted with these words, and the bot's answers to exactly that question. */
  const about = async (words) => {
    const { myMemberId, all } = await onServer()
    const posts = all.filter((m) => !m.botId && m.text.includes(words))
    const answers = all.filter((m) => m.botId === botId && m.text === answerTo(words))
    return { myMemberId, posts, answers }
  }
  /** Answered once, after it was posted, and the model asked it once. */
  const answeredOnce = ({ answers }, post, words) => {
    must(answers.length === 1, `the bot answered ${answers.length} times`)
    must(BigInt(answers[0].sequence) > BigInt(post.sequence), 'the answer is older than the question')
    const times = askedModel.filter((one) => one === words).length
    must(times === 1, `the model was asked this ${times} times`)
  }
  /** It is there once, as the owner's own message, marked, and with the time it was due as the time it was written. */
  const once = ({ myMemberId, posts }, words, due) => {
    must(posts.length === 1, `it was posted ${posts.length} times`)
    const [post] = posts
    must(post.memberId === myMemberId, 'it is not the owner\'s message')
    must(post.text === `@${BOT} ${words}\n\n(Scheduled message)`, `it says ${JSON.stringify(post.text)}`)
    must(post.created === due, `it was due at ${iso(due)} and says ${post.created && iso(post.created)}`)
    return post
  }

  await check("start the server, the owner's app and a bot that answers in the channel", async () => {
    await model.start()
    await keyring.start()
    await server.prepare()
    desktop = new Desktop({ home: place('mina'), log: log('app'), keyring })
    minaGroups = await desktop.makeProfile()
    offerModel()
    const keys = { mina: await server.keygen('mina.key'), jo: await server.keygen('jo.key') }
    const { group } = await server.makeGroup({ name: GROUP, owner: 'Mina', ownerKey: 'mina.key', member: 'Jo', memberPublicKey: keys.jo })
    server.provision(minaGroups, { profileId: id(), groups: [group], keys: { [group]: 'mina.key' } })
    await server.start()
    await secondDevice(GROUP, minaGroups)
    await desktop.start()
    await desktop.enter()
    await desktop.openChannel(GROUP, 'general')
    const own = (await desktop.request('groups.list', {})).groups.find((one) => one.name === GROUP)
    groupId = own.groupId
    botChannel = own.channels.find((one) => one.name === 'general').channelId
    await until('the app accepts the keyring and writes message-cache/key', 15_000, () => existsSync(join(minaGroups, 'message-cache', 'key')) || undefined)
    assertKeyringAccepted()
    const pick = await connectModel()
    const { bot } = await desktop.request('bots.create', { look: { colour: 'teal', accessory: 'glasses' }, name: BOT, description: 'Answers brief Group questions.', clientRequestId: id(), slots: { talk: pick } })
    // It may ask the model for that one, and the next step counts what the model is asked.
    await until('the bot posts its first private message', 45_000, async () => (await desktop.request('bots.chat.list', { botId: bot.id, limit: 20 })).messages.some((m) => m.author === 'bot') || undefined)
    await desktop.openChannel(GROUP, 'general')
    botId = await addForEveryone(BOT)
    await sleep(1500)
    assertKeyringAccepted()
    const at = { groupId, channelId: botChannel, memberId: own.myMemberId }
    const { account, schedules } = await desktop.request('groups.schedules.list', at)
    must(!schedules.length, 'there is a schedule already')
    spot = { ...at, account }
  }, { stops: true })

  await check("a schedule fires on the app's own scheduler: posted once as the owner's, marked, and answered once", async () => {
    model.resetStats()
    const due = await set(FIRES)
    await sleep(due - Date.now() - 5000)
    must(!(await about(FIRES)).posts.length, 'it was posted before its time')
    await until('it is posted', 5000 + LOOKS_MS, async () => (await about(FIRES)).posts.length || undefined, 1000)
    await until('the bot answers it', 45_000, async () => (await about(FIRES)).answers.length || undefined, 1000)
    // Past the next two looks of the scheduler, which must find nothing more to do.
    await sleep(2 * 60_000 + 5000)
    const now = await about(FIRES)
    const post = once(now, FIRES, due)
    answeredOnce(now, post, FIRES)
    must(model.stats.total === 1, `the model was asked ${model.stats.total} times`)
    const one = await listed()
    must(one.lastAt === iso(due) && !one.skipped && !one.paused, `the app lists ${JSON.stringify(one)}`)
    await desktop.openChannel(GROUP, 'general')
    await picture('schedule-1-posted')
    return `due ${iso(due)}, on the server ${post.committed - due} ms later`
  }, { stops: true })

  await check('one that is due while the app is closed is posted once after the app is opened again', async () => {
    const due = await set(CLOSED)
    await desktop.stop()
    const closed = Date.now()
    must(closed < due, 'the app took too long to close, so nothing was missed')
    await sleep(due - Date.now() + 5000)
    must(!(await about(CLOSED)).posts.length, 'it was posted though the app was closed')
    const start = Date.now()
    desktop = new Desktop({ home: place('mina'), log: log('app-again'), keyring })
    await desktop.start()
    await desktop.enterAgain()
    // It waits until the bot listens, at most HOLD_MS of ChannelSchedules.ts, and past that it is posted without an answer.
    await until('it is posted', OPENS_MS + LOOKS_MS + 120_000, async () => (await about(CLOSED)).posts.length || undefined, 1000)
    await sleep(60_000 + 15_000)
    const now = await about(CLOSED)
    const post = once(now, CLOSED, due)
    must(post.committed >= start, 'it was posted before the app was opened again')
    answeredOnce(now, post, CLOSED)
    const one = await listed()
    must(one.lastAt === iso(due) && !one.skipped && !one.lastUnsure, `the app lists ${JSON.stringify(one)}`)
    return `closed ${due - closed} ms before it was due, posted ${post.committed - start} ms after the app was started, and answered once`
  }, { stops: true })

  await check('a paused one posts nothing at its time', async () => {
    const due = await set(PAUSED)
    const { id: schedule } = await listed()
    await desktop.request('groups.schedules.pause', { ...spot, id: schedule, paused: true })
    must(Date.now() < due, 'it was due before it was paused')
    const one = await listed()
    must(one.paused && !one.nextAt, `the app lists ${JSON.stringify(one)}`)
    // The two before were posted within this time.
    await sleep(due - Date.now() + LOOKS_MS)
    must(!(await about(PAUSED)).posts.length, 'it was posted though it was paused')
    must((await listed()).paused, 'it is not paused any more')
    await desktop.openChannel(GROUP, 'general')
    // Read anew: a panel that is open already may show it as it was before.
    if (await desktop.has('Close Channel info')) await desktop.click('Close Channel info')
    await desktop.click('Channel info')
    await until('the window lists it as paused', 15_000, async () => (await desktop.has('Resume schedule: ' + PAUSED)) || undefined)
    await desktop.js(`document.querySelector('[aria-label="Resume schedule: ${PAUSED}"]').scrollIntoView({ block: 'center' })`)
    await picture('schedule-2-paused')
  })

  await check('with the app closed, another device of the owner reads all of it from the server', async () => {
    await desktop.stop()
    const { myMemberId, all } = await onServer()
    // Everything the bot said is in it, so an answer to something else, or one too many, shows here too.
    const said = all.filter((m) => m.botId || m.text.endsWith('(Scheduled message)')).map((m) => [m.botId === botId ? 'bot' : !m.botId && m.memberId === myMemberId ? 'owner' : 'somebody else', m.text])
    const wanted = [FIRES, CLOSED].flatMap((words) => [['owner', `@${BOT} ${words}\n\n(Scheduled message)`], ['bot', answerTo(words)]])
    must(JSON.stringify(said) === JSON.stringify(wanted), `the server has ${JSON.stringify(said)}`)
    must(!askedModel.includes(PAUSED), 'the model was asked the paused question')
    return `${all.length} messages in the channel`
  })

  for (const what of [
    'a schedule that repeats: it is set to a new time for each step here, so its second day is only in tests/mms/groups/channelSchedules.test.ts.',
    'an answer of the server that is lost while it is posted, and a second computer that stands in. The first is only in those tests, the second is not in this app.',
    'a bot that made its Group: a new Group goes through Mousse Plus, which this run never reaches.',
    'a follow-up on a returned result: handoffs and continuations are switched off in the app.'
  ]) console.log('not checked here: ' + what)
}

try {
  if (option.schedules) await runSchedulesScenario()
  else if (option['guarded-reads']) await runGuardedReadsScenario()
  else if (option['group-setup']) await runGroupSetupScenario()
  else if (option['split-reply']) await runSplitReplyScenario()
  else await runDefaultScenario()
} catch (error) {
  console.log('stopped:', error.message)
  if (!results.some((r) => !r.passed)) results.push({ name: 'the run', passed: false, why: error.message })
} finally {
  await desktop?.stop().catch((error) => console.log('the app did not end:', error.message))
  await keyring.stop().catch((error) => console.log('the keyring did not end:', error.message))
  await model.close().catch((error) => console.log('the model stand-in did not end:', error.message))
  await server.stop().catch((error) => console.log('the server did not end:', error.message))
  writeFileSync(join(out, 'bot-startup-log.txt'), said)
  writeFileSync(join(out, 'bot-startup-results.json'), JSON.stringify(results, null, 2))
  rmSync(folder, { recursive: true, force: true })
}
const failed = results.filter((r) => !r.passed)
console.log(failed.length ? `${failed.length} of ${results.length} failed` : `all ${results.length} passed`)
process.exit(failed.length ? 1 : 0)
