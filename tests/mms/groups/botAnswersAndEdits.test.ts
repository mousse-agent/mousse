/**
 * A bot answers a question once, and only as it stands: what happens when the question, or a message the bot was given
 * with it, is edited or removed while it works, and to an answer that was on its way when Mousse was updated.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GroupQuestion } from '../../../src/mms/bots/activation/BotEngine'
import { GroupResponders, type GroupRespondersDeps } from '../../../src/mms/groups/bots/GroupResponders'
import { ResponderStore } from '../../../src/mms/groups/bots/responderStore'
import type { Kept } from '../../../src/mms/groups/bots/responderWire'
import { ANN, FakeGroup, GROUP, HELP, hex, ME, no, settled } from './fakeGroup'
import { osVault } from './sealedFolder'

let root: string
let group: FakeGroup
let vault: ReturnType<typeof osVault>
/** What the model was asked, and how it answers. */
let asked: { text: string; signal: AbortSignal }[]
let think: (text: string, signal: AbortSignal) => Promise<string>
let turn: GroupRespondersDeps['turn']
let running: GroupResponders[]
let bot: string

const place = { groupId: GROUP, channelId: HELP, memberId: ME }
const store = () => new ResponderStore(root, 'p1', () => vault)
const start = () => {
  const responders = new GroupResponders({
    groups: group.service, rights: async () => group.checked(), root, profileId: 'p1', owner: () => 'acc1', turn, codec: () => vault,
    handoffs: { note: async () => '', take: (_question, reply) => reply, done: () => undefined, originOf: () => ({ kind: 'none' }) },
    asks: async () => group.asks, route: () => ({ instanceId: 'claude', model: 'small' }), personal: async () => ({ pin: 'yes', instructions: '' }),
    models: { list: () => [{ instanceId: 'claude', model: 'small', label: 'Small' }], reply: (_settings, text, signal) => (asked.push({ text, signal }), think(text, signal)) }
  })
  running.push(responders)
  responders.start()
  return responders
}
const make = async (responders: GroupResponders, name = 'Helper') => {
  const { botId } = await responders.save({ ...place, name, instructions: '', instanceId: 'claude', model: 'small', allowed: [ME], everyone: true, opId: 'make-' + name, expectedRevision: String(group.revision), account: 'acc1' })
  await settled()
  return botId
}
const restart = async () => {
  running.at(-1)!.stop()
  const responders = start()
  await settled()
  return responders
}
const replies = () => group.asked.filter(({ op }) => op === 'groups.bots.reply').map(({ input }) => input)
/** Waits for the next answer of the model until `say`. */
const slowly = () => {
  const waits: ((text: string) => void)[] = []
  think = () => new Promise((resolve) => waits.push(resolve))
  return { say: async (text: string) => { waits.at(-1)!(text); await settled() } }
}
/** What happens once, right before the Group gets a request, or once it has it and its receipt is not here yet. */
const once = (when: 'before' | 'after', op: string, act: () => unknown) => {
  group[when] = (now) => {
    if (now !== op) return
    group[when] = () => undefined
    return act()
  }
}
const lost = () => { throw no('unavailable') }

beforeEach(async () => {
  root = join(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'edits-')), 'bots')
  group = new FakeGroup()
  vault = osVault()
  asked = []
  running = []
  turn = undefined
  think = async (text) => `answer to ${text}`
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  bot = await make(start())
})
afterEach(() => {
  for (const responders of running) responders.stop()
  rmSync(join(root, '..'), { recursive: true, force: true })
  vi.restoreAllMocks()
})

it('starts again with the new words when the question is edited while it works', async () => {
  const model = slowly()
  const q = group.mention(bot, ANN, 'Which day?')
  await settled()
  group.edit(q, 'Which hour?')
  await settled()
  expect(asked.map(({ text, signal }) => [text, signal.aborted])).toEqual([['Which day?', true], ['Which hour?', false]])
  await model.say('At nine')
  expect(group.texts()).toEqual(['At nine'])
  expect(replies()).toMatchObject([{ replyTo: q, version: group.feed[0]!.version }])
})

it.each([
  ['is removed', (q: string) => group.remove(q)],
  ['names it no more', (q: string) => group.edit(q, 'Never mind', false)]
])('says nothing when the question %s while it works, and answers the next one', async (_, happens) => {
  const model = slowly()
  const q = group.mention(bot, ANN, 'Which day?')
  await settled()
  happens(q)
  await settled()
  expect(asked[0]!.signal.aborted).toBe(true)
  group.mention(bot, ANN, 'And you?')
  await settled()
  await model.say('Fine')
  expect(asked.map(({ text }) => text)).toEqual(['Which day?', 'And you?'])
  expect(group.texts()).toEqual(['Fine'])
})

it.each(['a person', 'another bot'])('starts again when %s asked and the first words are edited after its last look, also when Mousse restarts before', async (who) => {
  let q: string
  if (who === 'a person') q = group.mention(bot, ANN, 'Which day?')
  else {
    group.asks = true
    const first = await make(running[0]!, 'First')
    think = async (text) => (text === 'Pass it on' ? `Which day? <@${bot}>` : `answer to ${text}`)
    q = group.mention(first, ANN, 'Pass it on')
  }
  // Nothing tells the bot of it: the edit reaches the Group just before the reply does.
  let edited = 0
  group.before = (op) => {
    if (op !== 'groups.bots.reply' || replies().length < (who === 'a person' ? 0 : 1) || edited++) return
    group.feed.find((row) => row.messageId === q)!.version = hex(7777)
  }
  await settled()
  await restart()
  const last = asked.at(-1)!.text
  expect(replies().slice(-2).map(({ version }) => version)).toEqual(['0', hex(7777)])
  expect(group.texts().filter((text) => text === `answer to ${last}`)).toHaveLength(1)
  expect(asked.filter(({ text }) => text === last)).toHaveLength(2)
})

it('has answered when its reply arrived, though the receipt was lost and the question was edited then', async () => {
  once('after', 'groups.bots.reply', lost)
  const q = group.mention(bot, ANN, 'Which day?')
  await settled()
  group.edit(q, 'Which hour?')
  await restart()
  expect(group.texts()).toEqual(['answer to Which day?'])
  expect(asked).toHaveLength(1)
  group.mention(bot, ANN, 'And you?')
  await settled()
  expect(group.texts()).toEqual(['answer to Which day?', 'answer to And you?'])
})

it.each([
  ['edited', (q: string) => group.edit(q, 'Which hour?'), ['One', 'Two']],
  ['edited so that it names the bot no more', (q: string) => group.edit(q, 'Never mind', false), ['One', 'Two']],
  ['removed', (q: string) => group.remove(q), ['One']]
])('posts the rest of an answer when the question is %s after its first message', async (_, happens, there) => {
  think = async () => 'One\n[NEXT MESSAGE]\nTwo'
  let q = ''
  once('after', 'groups.bots.reply', () => happens(q))
  q = group.mention(bot, ANN, 'Which day?')
  await settled()
  await restart()
  expect(group.texts()).toEqual(there)
  expect(asked).toHaveLength(1)
  if (there.length > 1) expect(replies().map(({ first, version }) => [first, version])).toEqual([[undefined, '0'], [[...group.ids.values()][0], '0']])
})

it('answers nothing that is listed as answered, nor again and again what the Group refuses in the words it lists', async () => {
  running[0]!.stop()
  group.mention(bot, ANN, 'Done elsewhere')
  group.feed[0]!.kept.answer = hex(9500)
  group.mention(bot, ANN, 'Stuck')
  group.mention(bot, ANN, 'Next')
  group.before = (op) => { if (op === 'groups.bots.reply' && asked.at(-1)!.text === 'Stuck') throw no('question_changed') }
  start()
  await settled()
  expect(asked.map(({ text }) => text)).toEqual(['Stuck', 'Next'])
  expect(group.texts()).toEqual(['answer to Next'])
})

describe('a question in the replies to a message', () => {
  const said = (text: string, parentId?: string) => group.history.push({ channelId: HELP, memberId: ANN, text, ...(parentId ? { parentId } : {}) })
  const given = (nth = -1) => asked.at(nth)!.text.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line).text as string)
  beforeEach(() => {
    said('Good morning')
    said('Two posters')
    said('The blue one is nicer', hex(5001))
    said('Lunch?')
    said('Of the other message', hex(5000))
  })

  it('is answered there, with that message and its replies, and then what else was said in the channel', async () => {
    group.mention(bot, ANN, 'Which one?', HELP, { parentId: hex(5001) })
    await settled()
    expect(given()).toEqual(['Good morning', 'Lunch?', 'Two posters', 'The blue one is nicer'])
    expect(replies()).toMatchObject([{ parentId: hex(5001), replyTo: hex(1001) }])
  })

  it.each([
    ['is edited', () => group.change(2, 'The red one is nicer'), ['Good morning', 'Lunch?', 'Two posters', 'The red one is nicer']],
    ['is removed', () => group.change(1), ['Good morning', 'Lunch?', 'The blue one is nicer']]
  ])('starts again when a message it was given %s while it works, or unseen before it posts', async (_, happens, now) => {
    const model = slowly()
    group.mention(bot, ANN, 'Which one?', HELP, { parentId: hex(5001) })
    await settled()
    happens()
    await settled()
    expect(asked.map(({ signal }) => signal.aborted)).toEqual([true, false])
    expect(given()).toEqual(now)
    // This one is told to nobody: the bot looks before it posts.
    Object.assign(group.history[3]!, { text: 'Dinner?', version: hex(7999) })
    await model.say('Too early')
    expect(group.texts()).toEqual([])
    expect(given()).toEqual(now.map((text) => (text === 'Lunch?' ? 'Dinner?' : text)))
    await model.say('That one')
    expect(group.texts()).toEqual(['That one'])
  })
})

describe('an answer that was on its way when Mousse was updated', () => {
  const opOf = (messageId: string, n?: number) => createHash('sha256').update(JSON.stringify([bot, messageId, ...(n ? [String(n)] : [])])).digest('hex')
  /** The app stops with its answer unsent, and what it keeps is as the version of before kept it. */
  const update = async (answer: string) => {
    think = async () => answer
    group.before = (op) => { if (op === 'groups.bots.reply') lost() }
    const q = group.mention(bot, ANN, 'Which day?')
    await settled()
    running[0]!.stop()
    group.before = () => undefined
    const kept = store().load('acc1')[0]!
    const { version: _, first: _first, read: _read, ...pending } = kept.pending!
    // It kept the numbers of the questions.
    store().save({ ...kept, cursor: '0', pending: { ...pending, cursor: '1' } } as Kept)
    asked = []
    think = async (text) => `new answer to ${text}`
    return q
  }
  const was = (q: string, text: string, n?: number) => {
    group.posted.set(opOf(q, n), { channelId: HELP, text })
    group.ids.set(opOf(q, n), hex(9100 + (n ?? 0)))
    group.feed[0]!.kept.answer ??= hex(9100)
  }

  it('was the answer when the Group has it', async () => {
    was(await update('Monday'), 'Monday')
    await restart()
    group.mention(bot, ANN, 'And you?')
    await settled()
    expect(group.texts()).toEqual(['Monday', 'new answer to And you?'])
    expect(asked).toHaveLength(1)
  })

  it.each(['not there', 'never sent'])('is made anew under another name when it is %s, also with the words of now', async (how) => {
    const q = await update('Monday')
    if (how === 'not there') group.kept.set(opOf(q), { text: 'Monday' })
    group.edit(q, 'Which hour?')
    await restart()
    expect(group.texts()).toEqual(['new answer to Which hour?'])
    expect(group.posted.has(opOf(q))).toBe(false)
    await restart()
    expect([asked.length, replies().filter(({ replyTo }) => replyTo === q).length]).toEqual([1, 1])
  })

  it('gets what is missing of its messages', async () => {
    const q = await update('One\n[NEXT MESSAGE]\nTwo\n[NEXT MESSAGE]\nThree')
    was(q, 'One')
    was(q, 'Two', 1)
    await restart()
    expect(group.texts()).toEqual(['One', 'Two', 'Three'])
    expect(replies().at(-1)).toMatchObject({ first: hex(9100), version: '0', text: 'Three' })
    expect(asked).toEqual([])
  })

  it('waits while nothing can be told of it', async () => {
    was(await update('Monday'), 'Monday')
    group.before = (op) => { if (op === 'groups.bots.reply.status') lost() }
    const responders = await restart()
    expect(asked).toEqual([])
    group.before = () => undefined
    responders.wake()
    await settled()
    expect([group.texts(), asked]).toEqual([['Monday'], []])
  })
})

it('goes on with what is asked after the server was restored from a backup, and answers nothing twice', async () => {
  for (const text of ['One', 'Two', 'Three']) {
    group.mention(bot, ANN, text)
    await settled()
  }
  // The backup has the first two, and the answer to the first alone.
  group.restore(2)
  delete group.feed[1]!.kept.answer
  group.mention(bot, ANN, 'Four')
  await settled()
  group.mention(bot, ANN, 'Five')
  await settled()
  expect(asked.map(({ text }) => text.split('\n').at(-1))).toEqual(['One', 'Two', 'Three', 'Four', 'Five'])
  expect(store().load('acc1')[0]!.cursor).toBe(group.placeOf(4))
})

it('keeps a place for the number of an earlier Mousse at once, before anybody asks', async () => {
  group.mention(bot, ANN, 'One')
  await settled()
  running[0]!.stop()
  store().save({ ...store().load('acc1')[0]!, cursor: '1' })
  await restart()
  expect(store().load('acc1')[0]!.cursor).toBe(group.placeOf(1))
  // The next question gets the number that the bot had come to.
  group.restore(0)
  group.mention(bot, ANN, 'Two')
  await settled()
  expect(asked.map(({ text }) => text.split('\n').at(-1))).toEqual(['One', 'Two'])
})

describe('what a personal bot does outside the Group', () => {
  let questions: GroupQuestion[]
  let personal: string
  let responders: GroupResponders
  /** The turn: each act it asks for, and how it ends. */
  let works: (question: GroupQuestion, signal: AbortSignal) => Promise<string>
  beforeEach(async () => {
    running[0]!.stop()
    group.members = new Map([[ME, 'Me']])
    group.help.memberIds = [ME]
    questions = []
    turn = (question, signal) => (questions.push(question), works(question, signal))
    personal = hex(404)
    group.bots.set(personal, 'Mine')
    group.help.botIds.push(personal)
    responders = start()
    await responders.admitted({
      ...place, botId: personal, mousseBotId: 'local', opId: 'add', owner: 'owner', epoch: 'device',
      admission: { owner: ME, name: 'Mine', about: '', skills: [], grants: [] }
    })
    await settled()
  })

  it('is done and told when the question is edited after the last look, and not repeated', async () => {
    const said: (string | undefined)[] = []
    works = async ({ act }) => {
      said.push(await act())
      group.edit(q, 'Send it to Bo')
      await settled()
      said.push(await act())
      return 'I sent it to Ann'
    }
    const q = group.mention(personal, ME, 'Send it to Ann')
    for (let i = 0; i < 3; i++) await settled()
    expect(said).toEqual([undefined, expect.stringContaining('Nothing was sent')])
    expect(questions.map(({ text }) => text)).toEqual(['Send it to Ann'])
    expect(replies()).toMatchObject([{ version: '0', text: 'I sent it to Ann' }])
    expect(group.texts()).toEqual(['I sent it to Ann'])
  })

  it.each([
    ['edited', () => { group.feed[0]!.version = hex(7777) }, 2],
    ['removed', () => { group.feed[0]!.kept.removed = true }, 1]
  ])('is not done when the question is %s before the last look', async (_, happens, turns) => {
    const said: (string | undefined)[] = []
    works = async ({ act }) => {
      if (questions.length === 1) happens()
      said.push(await act())
      return 'done'
    }
    group.mention(personal, ME, 'Send it to Ann')
    await settled()
    expect(said).toEqual([expect.stringContaining('Nothing was sent'), undefined].slice(0, turns))
    expect(group.texts()).toEqual(turns === 2 ? ['done'] : [])
  })

  it('is not done while the Group can not be asked, and the bot goes on', async () => {
    works = async ({ act }) => (await act()) ?? 'done'
    group.before = (op) => { if (op === 'groups.bots.check') lost() }
    group.mention(personal, ME, 'Send it to Ann')
    await settled()
    expect(group.texts()).toEqual([expect.stringContaining("can't check the Group now")])
  })

  it('goes out on a later Send only while the question says the same', async () => {
    works = async () => 'It waits for you'
    const messageId = group.mention(personal, ME, 'Send it to Ann')
    await settled()
    const held = { groupId: GROUP, groupBotId: personal, memberId: ME, messageId, version: '0' }
    expect((await responders.stillAlone(held))?.still()).toBe(true)
    expect(group.asked.findLast(({ op }) => op === 'groups.bots.check')!.input).toMatchObject({ replyTo: messageId, version: '0', first: [...group.ids.values()][0] })
    group.edit(messageId, 'Send it to Bo')
    expect(await responders.stillAlone(held)).toBeUndefined()
  })
})
