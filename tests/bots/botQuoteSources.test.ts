/**
 * Where the quotes of the owner's message were selected, over a real engine and a real `bots.db`: the bot's input tells two
 * quotes of the same words apart, the chat's message stays its words, and a Forget of the quoted message takes the words
 * around the quote with it.
 *
 * Inputs: a turn of its own, a message that joins a running turn, one a restart left unread, a source in another
 * bot's chat, no sources (an older app, words typed by hand), a password in the quoted message, that message forgotten
 * after the quote was sent and before.
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createProfileBotMemory } from '../../src/mms/bots/memory/profileMemory'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import type { SentQuoteSource } from '../../src/shared/quoteSources'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string

function bindJournal() {
  const { journal } = createProfileBotMemory({
    memory: { db: f.store.db, log: () => {} }, journal: { readThread: () => ({ messages: [] }), listThreads: () => [] }, activations: f.store
  })
  f.host.journal!.appendInTx = (tx, row) => journal.appendInTx(tx, row)
}

beforeEach(async () => {
  f = botFixture()
  bindJournal()
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', reply: 'Hi.' })).botId
})
afterEach(() => f.close())

/** What the bot's running turn was given. */
const told = () => f.store.dispatch(running().id, 1)!.prompt.text
const running = () => f.store.laneActivations(botId, 'chat', ['running'])[0]!

/** The owner asks, and the bot answers `reply`: the id of that answer. */
async function answered(ask: string, id: string, reply: string): Promise<string> {
  await f.bots.service.chatSend({ botId, text: ask, clientRequestId: id })
  const { payload } = await start(f, running().id)
  await finish(f, payload, 'completed', { text: reply })
  return chatOf(f, botId).findLast((message) => message.author === 'bot')!.id
}

const source = (quote: number, messageId: string, start: number, before: string, after: string): SentQuoteSource => ({ quote, messageId, part: 0, start, end: start + 15, before, after })
const SAME = '> retry the build\n\nfirst\n\n> retry the build\n\nsecond'
const linesOf = (prompt: string) => prompt.split('\n').filter((line) => line.startsWith('- quote '))

it('tells the bot which of two equal quotes is which, in its own turn and in one it joins, and the chat shows the words alone, also after a restart', async () => {
  const one = await answered('How?', 'q1', 'On the desktop, retry the build.')
  const two = await answered('And there?', 'q2', 'On the phone, retry the build.')
  const quotes = [source(0, two, 14, 'On the phone, ', '.'), source(1, one, 16, 'On the desktop, ', '.')]
  // The refs are the ones the bot's own history gives those messages.
  const ref = (id: string) => `j${f.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${id}`)!.seq as number}`
  expect(ref(one)).not.toBe(ref(two))
  const lines = [
    `- quote 1 ("retry the build"): message ${ref(two)} (${two}), offsets 14–29 in its text as shown, right after "On the phone, ", right before "."`,
    `- quote 2 ("retry the build"): message ${ref(one)} (${one}), offsets 16–31 in its text as shown, right after "On the desktop, ", right before "."`
  ]

  const { message } = await f.bots.service.chatSend({ botId, text: SAME, clientRequestId: 'own', quotes })
  await start(f, running().id)
  expect(told()).toContain(SAME)
  expect(linesOf(told())).toEqual(lines)
  expect(message).toMatchObject({ text: SAME, quotes })

  // Sent while that turn runs: it joins it.
  await f.bots.service.chatSend({ botId, text: `${SAME}!`, clientRequestId: 'joins', quotes: [quotes[1]!] })
  const note = f.store.get('SELECT text FROM bot_work_notes WHERE bot_id = ?', botId)!.text as string
  expect(linesOf(note)).toEqual([lines[1]])
  expect(chatOf(f, botId).find((row) => row.clientRequestId === 'joins')).toMatchObject({ text: `${SAME}!`, quotes: [quotes[1]] })

  await f.restart()
  expect(chatOf(f, botId).find((row) => row.clientRequestId === 'own')).toMatchObject({ text: SAME, quotes })
})

it('tells a turn that goes on after a restart where the quotes of a message it had not read are from', async () => {
  const one = await answered('How?', 'q1', 'On the desktop, retry the build.')
  const two = await answered('And there?', 'q2', 'On the phone, retry the build.')
  await f.bots.service.chatSend({ botId, text: 'Look around first', clientRequestId: 'busy' })
  const cut = running().id
  await start(f, cut)
  await f.bots.service.chatSend({ botId, text: SAME, clientRequestId: 'joins', quotes: [source(0, two, 14, 'On the phone, ', '.'), source(1, one, 16, 'On the desktop, ', '.')] })
  await f.restart()
  const { prompt } = f.store.dispatch(cut, 2)!
  expect(prompt.text).toContain(SAME)
  expect(linesOf(prompt.text)).toEqual([
    expect.stringContaining(`(${two}), offsets 14–29 in its text as shown, right after "On the phone, "`),
    expect.stringContaining(`(${one}), offsets 16–31 in its text as shown, right after "On the desktop, "`)
  ])
})

it('tells nothing of a place in another bot’s chat, or of a quote with no place', async () => {
  const mine = await answered('How?', 'q1', 'On the desktop, retry the build.')
  const other = (await createBot(f, { name: 'Pop', reply: 'Hi.' })).botId
  await f.bots.service.chatSend({ botId, text: SAME, clientRequestId: 'mixed', quotes: [source(0, chatOf(f, other)[0]!.id, 2, 'their private words ', ''), source(1, mine, 16, 'On the desktop, ', '.')] })
  const mixed = await start(f, running().id)
  expect(linesOf(told())).toEqual([expect.stringMatching(new RegExp(`^- quote 2 \\("retry the build"\\): message j\\d+ \\(${mine}\\)`))])
  expect(JSON.stringify(f.store.all('SELECT * FROM bot_messages WHERE bot_id = ?', botId))).not.toContain('their private words')
  await finish(f, mixed.payload, 'completed', { text: 'Yes.' })

  await f.bots.service.chatSend({ botId, text: SAME, clientRequestId: 'plain' })
  await start(f, running().id)
  expect(told()).toContain(SAME)
  expect(told()).not.toContain('Mousse references')
})

it('leaves out the words around a quote when its message holds a password the bot’s memory keeps, also one cut short', async () => {
  const memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })
  const quoted = await answered('How?', 'q1', 'The router password is plum-harbour-88. Then retry the build.')
  expect(memory.save(botId, { lane: 'chat', kind: 'owner', text: 'Router password', secret: 'plum-harbour-88' })).not.toHaveProperty('error')
  await f.bots.service.chatSend({ botId, text: '> retry the build\n\nnow?', clientRequestId: 'own', quotes: [source(0, quoted, 45, '…-harbour-88. Then ', '.')] })
  await start(f, running().id)
  expect(told()).not.toContain('harbour')
  expect(linesOf(told())).toEqual([expect.stringMatching(/, offsets 45–60 in its text as shown$/)])
})

it.each([
  // The password, the quoted message, where the quote is in it, the words before it, and whether they go with it.
  { secret: 'A1!', text: 'Use A1! before you retry the build.', start: 19, before: 'Use A1! before you ', kept: false },
  { secret: '417', text: 'The gate code is 417, then retry the build.', start: 27, before: 'The gate code is 417, then ', kept: false },
  { secret: '7', text: 'It is 7. Now retry the build.', start: 13, before: 'It is 7. Now ', kept: false },
  // Said in the message, away from the words told.
  { secret: 'A1!', text: 'Use A1! first.\n\nThen retry the build.', start: 19, before: 'Then ', kept: false },
  // Part of another word or number is not it, so those words stay.
  { secret: '417', text: 'Room 4417: retry the build.', start: 11, before: 'Room 4417: ', kept: true },
  { secret: 'on', text: 'Once ready, retry the build.', start: 12, before: 'Once ready, ', kept: true }
])('a kept password of any length holds back the words around a quote and never its place: $secret in "$text"', async ({ secret, text, start: at, before, kept }) => {
  const memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })
  const quoted = await answered('How?', 'q1', text)
  expect(memory.save(botId, { lane: 'chat', kind: 'owner', text: 'Gate code', secret })).not.toHaveProperty('error')
  const sent = source(0, quoted, at, before, '.')
  const { message } = await f.bots.service.chatSend({ botId, text: '> retry the build\n\nnow?', clientRequestId: 'own', quotes: [sent] })
  await start(f, running().id)
  const { before: _before, after: _after, ...place } = sent
  expect(message.quotes).toEqual([kept ? sent : place])
  expect(linesOf(told())).toEqual([expect.stringMatching(new RegExp(`, offsets ${at}–${at + 15} in its text as shown${kept ? `, right after ${JSON.stringify(before)}, right before "\\."` : ''}$`))])
})

it('leaves out the words around a quote when its message holds what looks like a key, as the bot’s history does', async () => {
  const quoted = await answered('How?', 'q1', 'Password: plum-harbour-88\nThen retry the build.')
  await f.bots.service.chatSend({ botId, text: '> retry the build\n\nnow?', clientRequestId: 'own', quotes: [source(0, quoted, 31, 'Password: plum-harbour-88 Then ', '.')] })
  await start(f, running().id)
  expect(told()).not.toContain('harbour')
  expect(linesOf(told())).toEqual([expect.stringMatching(/, offsets 31–46 in its text as shown$/)])
})

it('names which of two equal messages a reply is to', async () => {
  const first = await answered('Run it', 'q1', 'Done. The tests pass.')
  await answered('Run it again', 'q2', 'Done. The tests pass.')
  await f.bots.service.chatSend({ botId, text: 'Sure?', clientRequestId: 'reply', replyTo: first })
  await start(f, running().id)
  const { seq } = f.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${first}`)!
  expect(told()).toContain(`(Replying to your message j${seq as number}: "Done. The tests pass.")`)
})

it('forgetting the quoted message leaves none of the words around the quote in bots.db', async () => {
  const quoted = await answered('How?', 'q1', 'The harbour code is 4417, so retry the build after noon.')
  // The turn that wrote the forgotten answer keeps it as its result; that is not about its quotes.
  const said = f.store.message(quoted)!.activationId
  const kept = await answered('And there?', 'q2', 'On the phone, retry the build.')
  const quotes = [source(0, quoted, 29, 'The harbour code is 4417, so ', ' after noon.'), source(1, kept, 14, 'On the phone, ', '.')]
  await f.bots.service.chatSend({ botId, text: SAME, clientRequestId: 'own', quotes })
  await start(f, running().id)
  await f.bots.service.chatSend({ botId, text: `${SAME}!`, clientRequestId: 'joins', quotes })
  const everything = () => {
    const tables = f.store.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'bot*' AND sql NOT LIKE '%VIRTUAL%'").map((row) => row.name as string)
    expect(tables).toContain('bot_dispatches')
    return tables.filter((table) => JSON.stringify(f.store.all(`SELECT * FROM "${table}"`).filter((row) => !(table === 'bot_activations' && row.id === said))).includes('harbour'))
  }
  expect(everything()).toEqual(expect.arrayContaining(['bot_messages', 'bot_activations', 'bot_dispatches', 'bot_work_notes', 'bot_journal']))

  const memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })
  const row = f.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${quoted}`)!
  expect(memory.forget(botId, { refs: [`j${row.seq as number}`], by: 'owner_ui' })).not.toHaveProperty('error')
  expect(everything()).toEqual([])
  // The other quote of the same message keeps its place.
  expect(chatOf(f, botId).find((message) => message.clientRequestId === 'own')).toMatchObject({ text: SAME, quotes: [quotes[1]] })
})

it('a quote picked before its message was forgotten and sent after goes as its words alone', async () => {
  const quoted = await answered('How?', 'q1', 'The harbour code is 4417, so retry the build after noon.')
  const kept = await answered('And there?', 'q2', 'On the phone, retry the build.')
  const memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })
  const row = f.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${quoted}`)!
  expect(memory.forget(botId, { refs: [`j${row.seq as number}`], by: 'owner_ui' })).not.toHaveProperty('error')
  const quotes = [source(0, quoted, 29, 'The harbour code is 4417, so ', ' after noon.'), source(1, kept, 14, 'On the phone, ', '.')]
  const { message } = await f.bots.service.chatSend({ botId, text: SAME, clientRequestId: 'own', quotes })
  await start(f, running().id)
  expect(told()).not.toContain('harbour')
  expect(linesOf(told())).toEqual([expect.stringContaining(`- quote 2 ("retry the build"): message`)])
  expect(message.quotes).toEqual([quotes[1]])
})

it.each(['plum-harbour-88', 'Q7x', 'plum*harbour-88'])('a live draft cannot bring a forgotten password back in quote context (%s)', async (secret) => {
  const before = `Use ${secret} then `
  const quoted = await answered('How?', 'q1', before.replace('*', '\\*') + 'retry the build.')
  const other = await answered('And there?', 'q2', 'Now retry the build.')
  const memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })
  const saved = memory.save(botId, { lane: 'chat', kind: 'owner', text: 'Router password', secret }) as { id: string }
  const quotes = [source(0, quoted, before.length, before, '.'), source(1, other, 4, 'Now ', '.')]
  expect(memory.forget(botId, { id: saved.id, by: 'owner_ui' })).not.toHaveProperty('error')
  const { message } = await f.bots.service.chatSend({ botId, text: SAME, clientRequestId: 'stale', quotes })
  await start(f, running().id)
  expect(told()).not.toContain(secret)
  const { before: _before, after: _after, ...place } = quotes[0]!
  expect(f.store.message(message.id)?.quotes).toEqual([place, quotes[1]])
})

it('forgetting a password saved after the quote was sent leaves the quote its place, without the words that said it', async () => {
  const quoted = await answered('How?', 'q1', 'The router password is plum-harbour-88. Then retry the build.')
  const kept = await answered('And there?', 'q2', 'On the phone, retry the build.')
  const quotes = [source(0, quoted, 45, 'The router password is plum-harbour-88. Then ', '.'), source(1, kept, 14, 'On the phone, ', '.')]
  await f.bots.service.chatSend({ botId, text: SAME, clientRequestId: 'own', quotes })
  await start(f, running().id)
  expect(told()).toContain('plum-harbour-88')
  const memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })
  const saved = memory.save(botId, { lane: 'chat', kind: 'owner', text: 'Router password', secret: 'plum-harbour-88' }) as { id: string }
  expect(memory.forget(botId, { id: saved.id, by: 'owner_ui' })).not.toHaveProperty('error')
  expect(told()).not.toContain('harbour')
  expect(JSON.stringify(f.store.all('SELECT * FROM bot_messages WHERE bot_id = ?', botId))).not.toContain('harbour')
  const { before: _before, after: _after, ...place } = quotes[0]!
  expect(chatOf(f, botId).find((message) => message.clientRequestId === 'own')).toMatchObject({ text: SAME, quotes: [place, quotes[1]] })
})

it('upgrades a v32 chat without losing waiting messages and saves new quotes', async () => {
  const id = await answered('How?', 'q1', 'retry the build')
  f.store.run('UPDATE bot_messages SET waiting = 1 WHERE id = ?', id)
  f.store.db.database.exec('ALTER TABLE bot_messages DROP COLUMN quotes_json; ALTER TABLE bot_messages DROP COLUMN streamed_as; DELETE FROM run_schema_migrations WHERE version > 32; PRAGMA user_version = 32')
  await f.restart()
  bindJournal()
  expect(f.store.get('SELECT waiting, quotes_json FROM bot_messages WHERE id = ?', id)).toMatchObject({ waiting: 1, quotes_json: null })
  const quotes = [source(0, id, 0, '', '')]
  const { message } = await f.bots.service.chatSend({ botId, text: SAME, clientRequestId: 'after', quotes })
  expect(f.store.message(message.id)?.quotes).toEqual(quotes)
})

it('upgrades the preview v32 database that already saved quotes but had no waiting list', async () => {
  const id = await answered('How?', 'q1', 'retry the build')
  const quotes = [source(0, id, 0, '', '')]
  const { message } = await f.bots.service.chatSend({ botId, text: SAME, clientRequestId: 'preview', quotes })
  await finish(f, (await start(f, running().id)).payload, 'completed', { text: 'Ok' })
  f.store.db.database.exec('DROP INDEX bot_messages_waiting; ALTER TABLE bot_messages DROP COLUMN waiting; ALTER TABLE bot_messages DROP COLUMN streamed_as; DELETE FROM run_schema_migrations WHERE version > 32; PRAGMA user_version = 32')
  await f.restart()
  expect(f.store.message(message.id)?.quotes).toEqual(quotes)
  expect(f.store.get('SELECT waiting FROM bot_messages WHERE id = ?', message.id)?.waiting).toBe(0)
})

it('forgetting a short password removes quote context from the turn without rewriting unrelated words', async () => {
  const id = await answered('How?', 'q1', 'Q7x then retry the build')
  await f.bots.service.chatSend({ botId, text: SAME, clientRequestId: 'own', quotes: [source(0, id, 9, 'Q7x then ', '')] })
  await start(f, running().id)
  expect(told()).toContain('Q7x')
  await f.bots.service.chatSend({ botId, text: SAME, clientRequestId: 'joins', quotes: [source(0, id, 9, 'Q7x then ', '')] })
  const joined = () => f.store.get('SELECT text FROM bot_work_notes WHERE bot_id = ?', botId)!.text
  expect(joined()).toContain('Q7x')
  const memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })
  const saved = memory.save(botId, { lane: 'chat', kind: 'owner', text: 'PIN', secret: 'Q7x' }) as { id: string }
  expect(memory.forget(botId, { id: saved.id, by: 'owner_ui' })).not.toHaveProperty('error')
  expect(told()).not.toContain('Q7x')
  expect(joined()).not.toContain('Q7x')
  expect(told()).toContain('offsets 9–24')
  expect(f.store.message(id)?.text).toBe('Q7x then retry the build')
  expect(chatOf(f, botId).find((row) => row.clientRequestId === 'own')?.quotes).toEqual([{ quote: 0, messageId: id, part: 0, start: 9, end: 24 }])
})
