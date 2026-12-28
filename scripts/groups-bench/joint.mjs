// The desktop half of the joint phone + computer check (docs/groups-bench.md, "The joint check"). The phone half, its
// scenarios and drivers, is mousse-client's scripts/joint-check; `createJointWorld` gives the world those scenarios use.
//
// One plain Spaces server on loopback, with no recovery services. Mina has the desktop app and owns the Group. Jo has the
// phone app; Bea and Cy have the native client (no app). The phone reaches the desktop and the server only through fault
// proxies of its own. What the server holds is read from its own files, what the desktop allows from its own record, and
// what Bea and Cy see from their own clients: never from a screen.
//
// A part that neither the apps nor the Group offer yet, or that the bench cannot do yet, is `lacking`: a scenario that
// needs it is not run and ends as "not offered yet", with what is missing named. It never counts as passed.
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { NativeDevice } from './device.mjs'
import { FRESH_NEEDS, freshParts } from './joint-fresh.mjs'
import { Failed, until } from './lib.mjs'
import { desktopSide } from './joint-desktop.mjs'
import { pairPhone, setPhoneAccess, turnOnNetworking } from './pairing.mjs'
import { differences, readGeneral, readGroups, readRecord } from './record.mjs'

export const GROUP = 'Tide joint'
export const CHANNEL = 'general'
export const BOT = 'Helper'
export const NAMES = { owner: 'Mina', phone: 'Jo', b: 'Bea', c: 'Cy' }

/** The calls a phone's private conversation is made of (mousse-client src/ui/groups/privateClient.ts, PRIVATE_NATIVE). */
export const PRIVATE_CALLS = ['groups.private.channels', 'groups.private.status', 'groups.private.preview', 'groups.private.list', 'groups.private.open', 'groups.private.history', 'groups.private.start', 'groups.private.send', 'groups.private.people']
/** The calls of a bot's request and its owner's OK (mousse-client src/ui/groups/RequestLine.tsx). */
export const APPROVAL_CALLS = ['groups.requests.list', 'groups.requests.confirm']
/** The routes through which a phone asks its owner's computer to add a bot (mousse-client src/ui/groups/ownerComputer.ts). */
export const PHONE_ROUTES = ['groups.phone.personal.list', 'groups.phone.personal.add', 'groups.phone.personal.status']
/**
 * Where the desktop declares the calls a phone may make of it: the routes every device has, and those offered only to the
 * owner's own phone (`PHONE_GROUP_METHODS`). The first file that names a call counts.
 */
export const ROUTES_FILES = ['src/shared/bridge/phoneGroups.ts', 'src/shared/bridge/routed.ts']
export const ROUTES_FILE = ROUTES_FILES.join(' or ')

/** A part that is not there yet. Calling it fails; `notOffered` finds it before anything runs. */
export function lacking(why) {
  const part = async () => {
    throw new Failed(`not offered yet: ${why}`)
  }
  part.lacking = why
  return part
}

/** The world parts each action of the phone's scenarios uses, by path (`people.<who>` for the member it names). */
export const NEEDS = {
  'computer.requests': ['computer.requests'], 'computer.system-check': ['computer.answerSystemCheck'], 'computer.add': ['computer.pressAdd'],
  'computer.decline': ['computer.decline'], 'computer.access': ['computer.setPhoneAccess'], 'computer.restart': ['computer.restart'],
  'computer.wait-deadline': ['computer.deadlineMs'], 'computer.runs': ['computer.runs'], 'computer.change-action': ['computer.changeAction'],
  'computer.wait-request-end': ['computer.requestEndsMs'], 'admin.remove': ['admin.removeMember'], 'admin.take-right': ['admin.takeRight'],
  'server.bots': ['server.bots'], 'server.private': ['server.private', 'server.privateMessages'], 'server.requests': ['server.request'],
  'people.private': ['people.<who>.privateConversations', 'people.<who>.privateUnread'], 'people.send-private': ['people.<who>.privateSend'],
  'people.ask-bot': ['people.<who>.askBot'],
  'desktop.open-private-list': ['desktopSide.openList'], 'desktop.shows-by-itself': ['desktopSide.waitShown'], 'desktop.opens-private': ['desktopSide.open'],
  'desktop.reply-private': ['desktopSide.reply'], 'desktop.private': ['desktopSide.conversations'], 'desktop.remove': ['desktopSide.removeMember'], 'people.requests': ['people.<who>.requests'], 'phone.system-check': ['phone.confirmSystem'],
}

const at = (world, path) => path.split('.').reduce((value, key) => value?.[key], world)

/**
 * What a scenario needs that is not offered: by the desktop (a route a paired phone may call), by the Group (its calls,
 * as `groups.features` gives them to a member), or by the bench (a part of the world it cannot do yet). Empty: it can run.
 */
export function notOffered(scenario, { routes = [], features = [], featuresProblem } = {}, world = {}) {
  const missing = []
  const want = { bot: PHONE_ROUTES.map((call) => [call, routes.includes(call), `the desktop routes no ${call} for a paired phone (${ROUTES_FILE})`]),
    private: PRIVATE_CALLS.map((call) => [call, features.includes(call), `the Group offers no ${call}`]),
    approval: APPROVAL_CALLS.map((call) => [call, features.includes(call), `the Group offers no ${call}`]) }[scenario.kind ?? 'bot'] ?? []
  for (const [, offered, why] of want) if (!offered) missing.push(why + (featuresProblem && !why.includes('desktop') ? ` (groups.features: ${featuresProblem})` : ''))
  const parts = new Set((scenario.kind ?? 'bot') === 'bot' ? ['phoneAsOwner'] : [])
  for (const [action, args = {}] of scenario.steps) for (const path of NEEDS[action] ?? []) parts.add(path.replace('<who>', args.who ?? ''))
  // A fresh install (joint-fresh.mjs): its actions, and the link each one opens.
  for (const [action] of scenario.steps) for (const path of FRESH_NEEDS[action] ?? []) parts.add(path)
  for (const path of freshParts(scenario.steps)) parts.add(path)
  for (const path of parts) {
    const part = at(world, path)
    if (part === undefined || part === null) missing.push(`the bench has no ${path}`)
    else if (part.lacking) missing.push(`${path}: ${part.lacking}`)
  }
  return missing
}

/** The space's database, read alone, or undefined when a table it asks for is not there yet. */
function query(data, group, sql, ...args) {
  const db = new DatabaseSync(join(data, 'spaces', group, 'space.sqlite'), { readOnly: true })
  try {
    return db.prepare(sql).all(...args)
  } catch (error) {
    if (/no such table/.test(error.message)) return undefined
    throw error
  } finally {
    db.close()
  }
}
const hexUpper = (id) => id.toUpperCase()

/** The person's active bots in the channel, from the server's own files: `[{ botId, name }]`. */
export function serverBots(data, group, channel, owner) {
  return (query(data, group, 'SELECT hex(b.id) AS id, b.name FROM active_bots b JOIN channel_bots c ON c.bot_id = b.id WHERE hex(c.channel_id) = ? AND hex(b.owner) = ?', hexUpper(channel), hexUpper(owner)) ?? [])
    .map((row) => ({ botId: row.id.toLowerCase(), name: row.name }))
}

/** The private conversations of the channel and the messages in them, counted in the server's own files. */
/** Every private message of the channel as the server holds it, by its ID (lowercase hex), in order. */
export function serverPrivateMessages(data, group, channel) {
  return (query(data, group, 'SELECT lower(hex(m.id)) AS id FROM private_messages m JOIN private_conversations c ON c.id = m.conversation WHERE hex(c.channel) = ? ORDER BY m.conversation, m.seq', hexUpper(channel)) ?? [])
    .map((row) => ({ messageId: row.id }))
}

export function serverPrivate(data, group, channel) {
  const conversations = query(data, group, 'SELECT count(*) AS n FROM private_conversations WHERE hex(channel) = ?', hexUpper(channel))?.[0]?.n ?? 0
  const messages = query(data, group, 'SELECT count(*) AS n FROM private_messages m JOIN private_conversations c ON c.id = m.conversation WHERE hex(c.channel) = ?', hexUpper(channel))?.[0]?.n ?? 0
  return { conversations, messages }
}

/** The names of the Group's roles, from the server's own files. */
export const serverRoles = (data, group) => (query(data, group, 'SELECT name FROM roles ORDER BY name') ?? []).map((row) => row.name)

/** A member on their own native client, used as the phone's scenarios use people (steps-private.mjs, steps-approval.mjs). */
export function person(name, device) {
  /** #general of the Group, as this client names it. */
  const where = () => device.place()
  let readback = new Map()
  return {
    name, device,
    async privateConversations() {
      const versions = new Map()
      readback = versions
      const { groupId, channelId } = await where()
      const { conversations } = await device.request('groups.private.list', { groupId, channelId })
      const out = []
      for (const one of conversations) {
        const { conversationId, audienceVersion, page } = await device.request('groups.private.open', { groupId, conversationId: one.conversationId })
        if (!conversationId || conversationId !== one.conversationId || page?.groupId !== groupId || page.channelId !== channelId ||
            !Number.isSafeInteger(audienceVersion) || audienceVersion < 1 || !Array.isArray(page.messages)) {
          throw new Failed('The private page did not match the conversation')
        }
        const messages = page.messages.map(({ messageId, text }) => {
          if (!messageId || typeof text !== 'string') throw new Failed('Missing private message identity or text')
          return { messageId, text }
        })
        out.push({ conversationId, audienceVersion, messages })
      }
      if (readback !== versions) throw new Failed('A newer private read replaced this one')
      for (const { conversationId, audienceVersion } of out) versions.set(conversationId, { groupId, channelId, audienceVersion })
      return out
    },
    async privateUnread() {
      const { groupId, channelId } = await where()
      const { conversations } = await device.request('groups.private.list', { groupId, channelId })
      return conversations.reduce((sum, one) => sum + (one.unread ?? 0), 0)
    },
    async privateSend({ conversationId, text }) {
      const versions = readback
      const seen = versions.get(conversationId)
      versions.delete(conversationId)
      const { groupId, channelId } = await where()
      if (versions !== readback || !seen || seen.groupId !== groupId || seen.channelId !== channelId) {
        throw new Failed('Read the private conversation before replying')
      }
      const clientMessageId = randomBytes(16).toString('hex')
      // The answer is { intent, conversationId, receipt: { groupId, channelId, clientMessageId, messageId, sequence } }
      // (mousse-spaces private.rs, `confirmed`): the steps get the receipt.
      const { receipt } = await device.request('groups.private.send', { groupId, conversationId, audienceVersion: seen.audienceVersion, clientMessageId, text, mentions: [] }) ?? {}
      if (!receipt?.messageId || receipt.clientMessageId !== clientMessageId || receipt.groupId !== groupId || receipt.channelId !== channelId) {
        throw new Failed('The private send gave no receipt for this message')
      }
      return receipt
    },
    async askBot({ bot, text }) {
      const place = await where()
      const before = new Set(((await device.request('groups.requests.list', place)).requests ?? []).map((one) => one.requestId))
      await device.send({ ...place, clientMessageId: randomBytes(16).toString('hex'), text, mentions: [bot] })
      const asked = await until(`${name}'s request reaches the bot`, 60_000, async () => ((await device.request('groups.requests.list', place)).requests ?? []).find((one) => !before.has(one.requestId)))
      return { requestId: asked.requestId }
    },
    async requests() {
      return (await device.request('groups.requests.list', await where())).requests ?? []
    },
  }
}

/** What the desktop and the Group offer now: read from the desktop's routes, its own list, and a member's `groups.features`. */
export async function readOffers({ checkout, desktop, member }) {
  const declared = ROUTES_FILES.map((file) => join(checkout, file)).filter((file) => existsSync(file)).map((file) => readFileSync(file, 'utf8')).join('\n')
  const routes = PHONE_ROUTES.filter((call) => declared.includes(`'${call}'`))
  let features = []
  let featuresProblem
  try {
    const place = await member.place()
    features = (await member.request('groups.features', { groupId: place.groupId })).methods ?? []
  } catch (error) {
    featuresProblem = error.message
  }
  const desktopCalls = await desktop.request('groups.capabilities', {}).then((answer) => answer.capabilities ?? [], () => [])
  return { routes, features, featuresProblem, desktopCalls }
}

/** The Groups the server has files for: none while it has made no folder for them yet. */
export const groupsOn = (data) => (existsSync(join(data, 'spaces')) ? readGroups(data) : [])

/**
 * The key of the Group's owner as Mina's own Groups client keeps it for a Group it created (`creations` in its
 * `client.sqlite`, the raw 32 bytes the server's command line also reads). Only while that client is stopped: it holds
 * its database alone while it runs.
 */
export function ownerKeyOf(folder, group) {
  const db = new DatabaseSync(join(folder, 'client.sqlite'), { readOnly: true })
  try {
    const row = db.prepare("SELECT secret FROM creations WHERE state = 'created' AND hex(grp) = ?").get(group.toUpperCase())
    if (!row || row.secret.length !== 32) throw new Failed("Mina's client keeps no owner key for the Group it created")
    return Buffer.from(row.secret)
  } finally {
    db.close()
  }
}

/**
 * Starts the server, the desktop app and the members' clients, has Mina make the Group in the desktop app, starts the
 * phone app and gives the world of the phone's scenarios. `up`: what the run started, which it takes down (server,
 * desktop, phone, and here also `b`, `c` and the proxies). `FaultProxy`: mousse-client's (scripts/joint-check/fault-proxy.mjs).
 *
 * The Group is made by the desktop's own Groups client, through its own dialog with the server's setup link and code,
 * so it is a Group of one server with no keeper (its first record says so; one made with the server's command line has
 * none). No app can admit somebody by their key on a private server, so Jo's phone, Bea, Cy and the bot are admitted
 * with the server's command line, signed by Mina's owner key from her own client, while the server is stopped.
 */
export async function createJointWorld({ up, needs, place, step, FaultProxy, checkout }) {
  const { server, desktop, phone } = up
  const profile = () => randomBytes(16).toString('hex')
  const alias = 'groups-joint-0'
  let minaFolder, phoneKey, group, desktopGroupId
  await step('The server gets its keys and certificate, and waits for its creator', 'bench', async () => {
    server.pairCreator = true
    await server.prepare()
  })
  await Promise.all([
    step('The desktop app makes its profile', 'bench', async () => {
      minaFolder = await desktop.makeProfile()
      server.provision(minaFolder, { profileId: profile(), groups: [] })
    }),
    step('An emulator of its own starts, with the phone app', 'bench', async () => {
      await phone.start()
      await phone.install(needs.phone)
      phoneKey = await phone.makeKey(needs.keys, alias)
    }),
  ])
  await step(`Mina makes ${GROUP} on the server in the desktop app, with its setup link and code`, 'desktop screen', async () => {
    const before = new Set(groupsOn(server.data))
    await server.start()
    const setup = await server.creatorCode()
    await desktop.start()
    await desktop.enter()
    await desktop.makeServerGroup(GROUP, setup)
    group = await until('the server holds the new Group', 60_000, () => groupsOn(server.data).find((one) => !before.has(one)))
    desktopGroupId = await until('the desktop lists the Group', 60_000, async () => (await desktop.request('groups.list', {})).groups?.find((one) => one.name === GROUP)?.groupId)
  })
  const made = { group, general: readGeneral(server.data, group) }
  const keys = {}
  await step(`Jo's phone, Bea, Cy and Mina's bot ${BOT} are admitted, signed by Mina's owner key (server command line)`, 'server command line', async () => {
    await desktop.stop()
    await server.stop()
    writeFileSync(server.file('mina-owner.key'), ownerKeyOf(minaFolder, group), { mode: 0o600 })
    const apply = async (...verb) => {
      const revision = /revision (\d+)/.exec(await server.cli(server.data, 'mina-owner.key', group, 'show'))?.[1]
      return server.cli(server.data, 'mina-owner.key', group, 'apply', await server.cli('op'), revision, ...verb)
    }
    await apply('member', NAMES.phone, phoneKey)
    for (const who of ['b', 'c']) await apply('member', NAMES[who], (keys[who] = await server.keygen(`${who}.key`)))
    await apply('bot', BOT, await server.keygen('bot.key'))
    const shown = await server.cli(server.data, 'mina-owner.key', group, 'show')
    made.ownerId = /^owner ([0-9a-f]{32}) /m.exec(shown)?.[1]
    made.botId = new RegExp(`^bot ([0-9a-f]{32}) ${BOT} owner`, 'm').exec(shown)?.[1]
    made.members = Object.fromEntries([...shown.matchAll(/^(?:owner|admin|member) ([0-9a-f]{32}) (.+)$/gm)].map(([, id, name]) => [name, id]))
    if (!made.ownerId || !made.botId || Object.keys(made.members).length !== 4) throw new Failed('the server command line did not admit everybody as asked')
  })
  const links = { computer: undefined, server: new FaultProxy({ target: { host: '127.0.0.1', port: server.port } }) }
  up.links = links
  await step('Everybody gets the way to the server; the phone through a fault proxy of its own', 'bench', async () => {
    for (const who of ['b', 'c']) server.provision(place(who), { profileId: profile(), groups: [group], keys: { [group]: `${who}.key` } })
    const { port } = await links.server.listen()
    await phone.provision({ server, port, profileId: profile(), enrollments: [{ group, alias, publicKey: phoneKey }] })
    await server.start()
  })
  const people = {}
  await step('Bea and Cy open the Group on their own clients', 'native client', async () => {
    for (const who of ['b', 'c']) {
      up[who] = new NativeDevice({ binary: needs.client, folder: place(who) })
      people[who] = person(NAMES[who], up[who])
      await up[who].place()
    }
  })
  await step('The desktop app starts again, with networking on', 'desktop screen', async () => {
    await desktop.start()
    await desktop.enterAgain()
    await turnOnNetworking(desktop)
  })

  const status = await desktop.request('netEngine.status', {})
  const world = {
    phone, people, links,
    place: { group: GROUP, groupId: group, channel: CHANNEL, channelId: made.general, bot: BOT, botId: made.botId, me: NAMES.phone, owner: NAMES.owner },
    members: made.members,
    // The desktop offers the personal bot routes only to a phone of the bot's owner (src/shared/bridge/phoneGroups.ts).
    phoneAsOwner: lacking("the phone is Jo's own member, not a device of Mina, the bot's owner: the server's command line can add a member but not a device to one, and the phone app cannot ask to join as one"),
    phoneKey,
    server: {
      bots: ({ channelId }) => serverBots(server.data, group, channelId, made.ownerId).filter((bot) => bot.botId !== made.botId),
      private: ({ channelId }) => serverPrivate(server.data, group, channelId),
      privateMessages: ({ channelId }) => serverPrivateMessages(server.data, group, channelId),
      request: lacking('the bench reads no request from the server yet, as no client offers requests'),
    },
    computer: {
      name: status.name ?? status.ownName ?? 'the desktop',
      answerSystemCheck: (yes) => (yes ? desktop.armConsent() : desktop.disarmConsent()),
      setPhoneAccess: (level) => setPhoneAccess({ desktop, device: world.phoneDevice, level }),
      restart: async () => {
        await desktop.stop()
        await desktop.start()
        await desktop.enterAgain()
      },
      deadlineMs: 10 * 60_000,
      requests: lacking("the desktop's sheet of a phone's requests: the bench does not read it yet"),
      pressAdd: lacking("pressing Add on that sheet: the bench does not do it yet"),
      decline: lacking("declining on that sheet: the bench does not do it yet"),
      runs: lacking("how often the bot's action ran: the bench reads no owner journal of the desktop yet"),
      changeAction: lacking("changing the bot's action before the OK: the bench has no way to yet"),
    },
    admin: {
      removeMember: lacking("taking a member out: no client offers it at this commit, and the server's command line works only while the server is stopped"),
      takeRight: lacking("taking a bot right away (groups.rights.save from the desktop): not in the bench yet"),
    },
  }
  world.desktopSide = desktopSide({ desktop, place: { ...world.place, groupId: desktopGroupId } })
  world.offers = await readOffers({ checkout, desktop, member: up.b })
  return world
}

/** Every scenario starts here: the phone paired with the desktop through the fault proxy, with Full access. */
export async function pairWithFull({ world, desktop, step, proxyFor }) {
  await step('The phone pairs with the desktop through the fault proxy, with Full access', 'desktop record', async () => {
    const { row, proxy } = await pairPhone({ desktop, phone: world.phone, proxyFor })
    world.phoneDevice = row.device
    world.links.computer = proxy
  })
}

/**
 * The small scenario of what works today, after `pairWithFull`: the Group on the phone, a message each way read from the
 * server's own files, the simulated confirmation refusing and then letting through one Group change, and Full access
 * taken away and given back. `step` reports each part. Gives how many messages were written.
 */
export async function pairAndTalk({ world, desktop, server, step, run }) {
  const { phone, place } = world
  const sent = []
  const record = () => readRecord(server.data, place.groupId, place.channelId)
  const holds = (what) => step(what, 'server record', () => until(what, 30_000, () => {
    const rows = record()
    const problems = differences(sent, rows)
    return problems.length ? undefined : rows
  }).catch((error) => { throw new Failed(`${error.message}: ${differences(sent, record()).join('; ')}`) }))

  await step(`Jo opens #${place.channel} of ${place.group} on the phone`, 'phone screen', () => phone.openChannel(place.channel, place.group))
  const first = `Joint ${run} one from Jo`
  await step('Jo writes on the phone', 'phone screen', () => phone.write(first))
  sent.push({ text: first, sender: NAMES.phone, device: world.phoneKey })
  await holds("The server holds Jo's message once, signed by the phone's key")
  await step('Mina reads it on the desktop', 'desktop screen', async () => {
    await desktop.openChannel(place.group, place.channel)
    await until('the desktop shows Jo\'s message', 30_000, async () => ((await desktop.transcript()) ?? []).some((row) => row.text === first && row.sender === NAMES.phone && row.visible) || undefined)
  })
  const second = `Joint ${run} two from Mina`
  await step('Mina writes on the desktop', 'desktop screen', () => desktop.write(place.channel, second))
  sent.push({ text: second, sender: NAMES.owner })
  await holds("The server holds both, each once, in order")
  await step('Jo reads it on the phone', 'phone screen', () => until('the phone shows Mina\'s message', 40_000, async () => {
    await phone.reopenChannel(place.channel, place.group)
    return ((await phone.transcript()) ?? []).some((row) => row.text === second && row.sender === NAMES.owner) || undefined
  }))

  // SIMULATED: the bench's stand-in answers the desktop's system confirmation (consent.mjs). It shows that the app asks it
  // and obeys its answer, never that Touch ID or any OS check works.
  const groups = await desktop.request('groups.list', {})
  const groupId = (groups.groups ?? []).find((one) => one.name === place.group)?.groupId
  const role = async () => {
    const { version } = await desktop.request('groups.roles.list', { groupId })
    return desktop.request('groups.roles.save', { groupId, opId: randomBytes(16).toString('hex'), expectedVersion: version, name: 'Joint readers', memberIds: [] })
  }
  await step('Without an armed confirmation the desktop refuses its own Group change, and the server has none (SIMULATED Cancel)', 'server record', async () => {
    const said = await role().then(() => 'saved', (error) => String(error.message ?? error))
    if (!/not_confirmed|not confirmed/i.test(said)) throw new Failed(`the desktop answered "${said}", not that it was not confirmed`)
    if (serverRoles(server.data, place.groupId).includes('Joint readers')) throw new Failed('the server has the role all the same')
  })
  await step('With one armed confirmation it goes through, and the server has it (SIMULATED Confirm)', 'server record', async () => {
    await desktop.armConsent()
    await role()
    await until('the server has the role', 30_000, () => serverRoles(server.data, place.groupId).includes('Joint readers') || undefined)
    const answers = await desktop.consentAnswers()
    if (answers.confirmed !== 1 || answers.cancelled !== 1 || answers.armed) throw new Failed(`the stand-in answered ${JSON.stringify(answers)}, not one Confirm and one Cancel`)
  })
  await step("Full access is taken away, then given back, as the desktop's own record says", 'desktop record', async () => {
    await setPhoneAccess({ desktop, device: world.phoneDevice, level: 'read' })
    await setPhoneAccess({ desktop, device: world.phoneDevice, level: 'full' })
  })
  return sent.length
}
