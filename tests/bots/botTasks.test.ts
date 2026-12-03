/**
 * A bot's checklist on its summary (`BotSummary.tasks`): wired to the bot's open items in `BotMemoryStore`
 * (`asks_save`, `item_save`, Mousse-managed handoffs/promises/finishes), mapping all item states cleanly, dropping
 * when no open item remains, and notifying `BotEngine` ('changed') whenever items are added, updated, forgotten, or wiped.
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { botTaskItems } from '../../src/mms/bots/activation/botTasks'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { addUntrackedAsks, linkHandoffs, saveBotItem, trackReplyPromises } from '../../src/mms/bots/memory/items'
import { BOT_TASKS_SHOWN } from '../../src/shared/bots/personal/chat'
import { BOT_ITEMS_CLOSED_SHOWN_MS, type BotItem } from '../../src/shared/bots/personal/items'
import { botFixture, createBot, T0, type BotFixture } from './botFixture'

let f: BotFixture
let memory: BotMemoryStore
let botId: string
let firstActivation: string

const summary = () => f.bots.service.list().bots.find((bot) => bot.id === botId)!

beforeEach(async () => {
  f = botFixture({ realWipe: true })
  memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now })
  f.host.ownerAskMemory = memory
  await f.bots.reconcileOnStartup()
  const created = await createBot(f, { name: 'Pip', reply: 'Hello.' })
  botId = created.botId
  firstActivation = created.firstActivation
})

afterEach(() => {
  f.close()
})

it('shows open items from memory in creation order, keeps batch done items while open ones remain, and clears when all close', async () => {
  expect(summary().tasks).toBeUndefined()

  // Seed an owner message in the journal so asks_save can bind to it.
  const { message } = await f.bots.service.chatSend({ botId, text: 'Check logs, fix bug, drop old test', clientRequestId: 'm1' })
  const activation = f.store.laneActivations(botId, 'chat', ['running', 'queued'])[0]!
  memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: activation.id, sourceKey: `bm:${message.id}`, text: message.text })

  const saved = f.bots.tools.ownerAsks!.save(botId, activation.id, ['Check logs', 'Fix bug', 'Drop old test'], memory)
  expect(saved.map((entry) => entry.item)).toEqual(['i1', 'i2', 'i3'])
  expect(summary().tasks).toEqual([
    { id: 'i1', text: 'Check logs', status: 'pending', stage: 'todo' },
    { id: 'i2', text: 'Fix bug', status: 'pending', stage: 'todo' },
    { id: 'i3', text: 'Drop old test', status: 'pending', stage: 'todo' }
  ])

  // Move through open stages and add a note.
  f.clock.now += 1_000
  saveBotItem(memory, botId, { id: 'i1', state: 'investigating', note: 'Reading daemon logs', lane: 'chat' })
  saveBotItem(memory, botId, { id: 'i2', state: 'building', lane: 'chat' })
  expect(summary().tasks).toEqual([
    { id: 'i1', text: 'Check logs', status: 'in_progress', stage: 'investigating', note: 'Reading daemon logs' },
    { id: 'i2', text: 'Fix bug', status: 'in_progress', stage: 'building' },
    { id: 'i3', text: 'Drop old test', status: 'pending', stage: 'todo' }
  ])

  saveBotItem(memory, botId, { id: 'i1', state: 'in_dev', lane: 'chat' })
  saveBotItem(memory, botId, { id: 'i2', state: 'approved', lane: 'chat' })
  saveBotItem(memory, botId, { id: 'i3', state: 'waiting', note: 'Confirm scope', lane: 'chat' })
  expect(summary().tasks?.map((item) => [item.id, item.status, item.stage])).toEqual([
    ['i1', 'in_progress', 'in_dev'],
    ['i2', 'in_progress', 'approved'],
    ['i3', 'pending', 'waiting']
  ])

  // i1 finishes done (kept while i2/i3 are still open); i3 is dropped (omitted).
  f.clock.now += 1_000
  saveBotItem(memory, botId, { id: 'i1', state: 'done', lane: 'chat' })
  saveBotItem(memory, botId, { id: 'i3', state: 'dropped', lane: 'chat' })
  expect(summary().tasks).toEqual([
    { id: 'i1', text: 'Check logs', status: 'completed', stage: 'done', note: 'Reading daemon logs' },
    { id: 'i2', text: 'Fix bug', status: 'in_progress', stage: 'approved' }
  ])

  // Once the last open item closes, the checklist disappears cleanly.
  f.clock.now += 1_000
  saveBotItem(memory, botId, { id: 'i2', state: 'done', lane: 'chat' })
  expect(summary().tasks).toBeUndefined()

  // A new open item later does not bring back earlier closed items.
  f.clock.now += 1_000
  saveBotItem(memory, botId, { text: 'New task tomorrow', state: 'todo', lane: 'chat' })
  expect(summary().tasks).toEqual([
    { id: 'i4', text: 'New task tomorrow', status: 'pending', stage: 'todo' }
  ])
})

it('notifies BotEngine when items change via asks_save, item_save, Mousse updates, forget, and wipe', async () => {
  const changed: string[] = []
  f.bots.events.on('changed', (event: { botId?: string }) => {
    if (event.botId === botId) changed.push(event.botId)
  })

  // 1. item_save
  changed.length = 0
  const seq = memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: firstActivation, sourceKey: 'bm:msg-1', text: 'Remember secret project X' })!
  saveBotItem(memory, botId, { text: 'Track secret project X', source: `j${seq}`, lane: 'chat' })
  expect(changed.length).toBeGreaterThan(0)
  expect(summary().tasks).toHaveLength(1)

  // 2. memory_forget removes the item citing that row and notifies changed
  changed.length = 0
  memory.forget(botId, { refs: [`j${seq}`], by: 'chat' })
  expect(changed.length).toBeGreaterThan(0)
  expect(summary().tasks).toBeUndefined()

  // 3. Mousse-managed updates: linkHandoffs, addUntrackedAsks, trackReplyPromises, finishItem, linkItem
  changed.length = 0
  linkHandoffs(memory, botId, firstActivation, [{
    id: 'job-1', botId, activationId: firstActivation, threadId: 'thread:child-1', title: 'Investigate build',
    request: 'Investigate build', state: 'running', askedBy: 'owner', createdAt: new Date(f.clock.now).toISOString(),
    updatedAt: new Date(f.clock.now).toISOString()
  }])
  expect(changed.length).toBeGreaterThan(0)
  expect(summary().tasks?.some((item) => item.text === 'Investigate build')).toBe(true)

  changed.length = 0
  const digestSeq = memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: firstActivation, sourceKey: 'bm:msg-2', text: 'Audit CI' })!
  addUntrackedAsks(memory, botId, [{ text: 'Audit CI', seqs: [digestSeq] }], { fromSeq: 1, throughSeq: digestSeq })
  expect(changed.length).toBeGreaterThan(0)
  expect(summary().tasks?.some((item) => item.text === 'Audit CI')).toBe(true)

  changed.length = 0
  trackReplyPromises(memory, botId)
  const replyId = 'bm_act_p_d1'
  memory.append({ botId, kind: 'bot_msg', lane: 'chat', who: 'bot', activationId: firstActivation, sourceKey: `bm:${replyId}`, text: "I'll update the release notes right after." })
  f.store.insertMessage({ id: replyId, botId, at: new Date(f.clock.now).toISOString(), author: 'bot', kind: 'text', text: "I'll update the release notes right after.", chips: [], askId: null, error: null, activationId: firstActivation, attachments: null, clientRequestId: null })
  trackReplyPromises(memory, botId)
  expect(changed.length).toBeGreaterThan(0)
  expect(summary().tasks?.some((item) => item.text.toLowerCase().includes('release notes'))).toBe(true)

  // 4. wipeHistory clears items and notifies changed
  changed.length = 0
  await f.bots.wipeMemory(botId, 'saved')
  expect(changed.length).toBeGreaterThan(0)
  expect(summary().tasks).toBeUndefined()
})

it('caps checklist at BOT_TASKS_SHOWN keeping open items first and skips stale done items', () => {
  const item = (n: number, patch: Partial<BotItem> = {}): BotItem => ({
    id: `i${n}`,
    text: `Item ${n}`,
    state: 'todo',
    links: [],
    by: 'chat',
    createdAt: new Date(T0 + n * 1000).toISOString(),
    updatedAt: new Date(T0 + n * 1000).toISOString(),
    rev: n,
    ...patch
  })
  const manyOpen = Array.from({ length: BOT_TASKS_SHOWN + 5 }, (_, idx) => item(idx + 1))
  const staleDone = item(999, {
    state: 'done',
    createdAt: new Date(T0).toISOString(),
    closedAt: new Date(T0 + 1000).toISOString()
  })
  const items = botTaskItems([staleDone, ...manyOpen], T0 + BOT_ITEMS_CLOSED_SHOWN_MS + 10_000)
  expect(items).toHaveLength(BOT_TASKS_SHOWN)
  expect(items[0]?.id).toBe('i6')
  expect(items.at(-1)?.id).toBe(`i${BOT_TASKS_SHOWN + 5}`)
})
