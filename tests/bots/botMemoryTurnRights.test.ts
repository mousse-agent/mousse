import { afterEach, expect, it } from 'vitest'
import { botMemoryTools } from '../../src/mms/run/mcp/appTools/botMemory'
import { createBotContextProvider } from '../../src/mms/bots/memory/contextPack'
import { createBotJournal } from '../../src/mms/bots/memory/capture'
import { appTurn } from '../run/appToolsFixture'
import { botFixture, createBot, finish, flush, start, type BotFixture } from './botFixture'
import { disposeFixtures, memoryFixture } from './memory/memoryFixture'

let f: BotFixture | undefined
afterEach(() => { f?.close(); disposeFixtures() })

/** Runs a schedule as the scheduler hands it over, for the occurrence `occurrenceKey`; its run. */
function occurrence(botId: string, scheduleId: string, occurrenceKey: string) {
  const { prompt, bot } = f!.jobStore.listJobs().find((job) => job.bot?.scheduleId === scheduleId)!
  const result = f!.bots.runScheduledOccurrence({ botId, scheduleId, prompt, ownerBegan: bot!.ownerBegan, occurrenceAt: new Date(f!.clock.now).toISOString(), occurrenceKey })
  if (result.kind !== 'started') throw new Error(JSON.stringify(result))
  return f!.store.activation(result.activationId)!
}

// Owner messages (including continuations), tapped answers and all bot-started chat kinds: memory rights must never come
// from the requested kind. A kind no build names does not run at all (botTurnKinds).
it.each([
  ['chat:message', true], ['chat:after:message', true], ['answer:question', true],
  ['create:bot', false], ['wake:event', false], ['question:q:default', false], ['botmsg:sender:message', false]
])('%s saves and forgets only with its turn’s memory rights', async (key, ownerStarted) => {
  f = botFixture()
  const { botId } = await createBot(f, { reply: 'Hello' })
  const memory = memoryFixture()
  const { store } = memory
  const saved = ['owner', 'note'].map((kind) => store.save(botId, { lane: 'chat', kind: kind as 'owner' | 'note', text: `Original ${kind}` }))
  const activation = await f.bots.enqueueChat(botId, key, 'Continue')
  await flush()
  const { payload } = await start(f, activation.id)
  const tools = new Map(botMemoryTools({ activationOf: (id) => f!.bots.tools.activationOf(id), memory: store }).map((tool) => [tool.name, tool]))
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await tools.get(name)!.handler(args, {
      caller: { threadId: payload.threadId, runId: payload.runId, provider: 'pi', accessLevel: 'lineage' },
      turn: { turnToken: 't', ...appTurn({ threadId: payload.threadId, runId: payload.runId }) },
      toolCallId: 'call', signal: new AbortController().signal, transport: 'mcp'
    })
    return { ...result, value: JSON.parse(result.text) }
  }
  for (const kind of ['owner', 'note']) {
    const result = await call('memory_save', { kind, text: `New ${kind}`, lane: 'chat', ownerStarted: true })
    expect(result.isError).toBeUndefined()
    expect(store.active(botId).find((entry) => entry.text === `New ${kind}`)?.kind).toBe(ownerStarted ? kind : 'run_note')
    if (!ownerStarted) expect(result.value).toMatchObject({ kind: 'run_note', note: 'In a run or a turn you started yourself, saves are run notes.' })
  }
  for (const entry of saved) {
    if ('error' in entry) throw new Error(entry.error)
    const result = await call('memory_save', { kind: 'owner', text: 'Replacement', replaces: entry.ref })
    expect(result.isError === true).toBe(!ownerStarted)
    if (!ownerStarted) expect(result.value.refused.message).toContain('A run or a turn you started yourself')
  }
  const hand = store.save(botId, { lane: 'owner_ui', kind: 'note', text: 'Owner edited words.' })
  if ('error' in hand) throw new Error(hand.error)
  const absorbed = await call('memory_save', { kind: 'note', text: 'Combined owner note.', merges: [hand.ref], ownerStarted: true })
  expect(absorbed.isError === true).toBe(!ownerStarted)
  if (!ownerStarted) expect(store.active(botId).find(e => e.id === hand.id)?.text).toBe('Owner edited words.')
  // Run notes may still be replaced in an unattended turn.
  if (!ownerStarted) {
    const note = store.active(botId).find((entry) => entry.kind === 'run_note')!
    const updated = await call('memory_save', { kind: 'note', text: 'Updated run note', replaces: note.ref })
    expect(updated.isError).toBeUndefined()
    expect((await call('memory_save', { kind: 'note', text: 'Combined run note', merges: [updated.value.ref] })).isError).toBeUndefined()
    expect(store.active(botId).some(e => e.id === note.id)).toBe(false)
  }
  const said = memory.message({ botId, id: 'owner-row', author: 'owner', text: 'Original owner' })
  const forgot = await call('memory_forget', { id: 'm1', refs: [`j${said}`], reason: 'Remove this' })
  if (ownerStarted) expect(forgot.isError).toBeUndefined()
  else {
    expect(forgot).toMatchObject({ isError: true, value: { refused: { code: 'scope_denied', message: 'Ask the owner in the chat.' } } })
    expect(store.active(botId).find((entry) => entry.id === 'm1')?.text).toBe('Original owner')
    expect(store.search(botId, { query: 'Original owner', kinds: ['chat'] }).some((hit) => hit.ref === `j${said}`)).toBe(true)
  }
  await finish(f, payload)
})

it.each([
  ['chat:message', true], ['answer:q', true], ['create:bot', false], ['wake:event', false], ['question:q:default', false]
])('%s gates the standing-wish fallback after the real dispatch', async (key, ownerStarted) => {
  f = botFixture()
  const { botId } = await createBot(f, { reply: 'Hello' })
  const memory = memoryFixture()
  const journal = createBotJournal({ store: memory.store, readThread: () => ({ messages: [] }), listThreads: () => [] })
  f.host.context = createBotContextProvider({ store: memory.store, journal })
  const activation = await f.bots.enqueueChat(botId, key, 'Continue')
  await flush()
  // Even owner-shaped history must not be promoted by a bot-started turn.
  memory.message({ botId, id: 'wish', activationId: activation.id, author: 'owner', text: 'Always keep your replies short.' })
  const { payload } = await start(f, activation.id)
  await finish(f, payload)
  expect(memory.store.active(botId).filter((entry) => entry.kind === 'owner')).toHaveLength(ownerStarted ? 1 : 0)
})

// Who started the turn: the owner, their schedule, another bot's message, and a webhook.
it('memory_read shows a saved password in the owner\'s turns, and not in one something outside started', async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  const { botId } = await createBot(f, { reply: 'Hello' })
  const { store } = memoryFixture()
  store.save(botId, { lane: 'chat', kind: 'owner', text: 'Statement PDFs', secret: 'ABCD1234' })
  const read = botMemoryTools({ activationOf: (id) => f!.bots.tools.activationOf(id), memory: store }).find((tool) => tool.name === 'memory_read')!
  const shows = async (activationId: string) => {
    await flush()
    const { payload } = await start(f!, activationId)
    const result = await read.handler({ ref: 'm1' }, {
      caller: { threadId: payload.threadId, runId: payload.runId, provider: 'pi', accessLevel: 'lineage' },
      turn: { turnToken: 't', ...appTurn({ threadId: payload.threadId, runId: payload.runId }) },
      toolCallId: 'call', signal: new AbortController().signal, transport: 'mcp'
    })
    expect(result.text).toContain('Statement PDFs')
    await finish(f!, payload)
    return result.text.includes('ABCD1234')
  }
  expect(await shows((await f.bots.enqueueChat(botId, 'chat:message', 'Open it')).id)).toBe(true)
  expect(await shows((await f.bots.enqueueChat(botId, 'botmsg:sender:message', 'Open it')).id)).toBe(false)
  const { scheduleId } = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Open the statement.' }, 'owner')
  expect(await shows(occurrence(botId, scheduleId, '2026-11-07T11:00').id)).toBe(true)
  expect(await shows(occurrence(botId, scheduleId, 'webhook:delivery-1').id)).toBe(false)
})

// What a turn sets to run later keeps who began it: a wake (a webhook's run sets none here), work at a time (only the
// owner's turn may set it) and a schedule.
it.each([
  ['the owner\'s message', 'chat:message', true], ['another bot\'s message', 'botmsg:sender:message', false], ['a webhook', 'webhook:delivery-1', false]
])('what a turn of %s sets for later reads a saved password only when the owner began it', async (_name, key, began) => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  const { botId } = await createBot(f, { reply: 'Hello' })
  const right = (id: string) => f!.bots.ownerBegan(f!.store.activation(id)!)
  const webhook = key.startsWith('webhook:')
  const setter = webhook ? occurrence(botId, f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Read the request.' }, 'owner').scheduleId, key)
    : await f.bots.enqueueChat(botId, key, 'Set these up')
  await flush()
  const { payload } = await start(f, setter.id)
  const dueAt = new Date(f.clock.now + 20 * 60_000).toISOString()
  const wake = webhook ? undefined : await f.bots.tools.wakes!.add(botId, setter.id, { brief: 'Look again.', dueAt })
  const timed = began ? f.bots.tools.reminders.add(botId, setter.id, { dueAt, text: 'Checking.', work: { title: 'Check', brief: 'Check the router.' } }) : undefined
  const { scheduleId } = f.bots.tools.schedules!.add(botId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Check the router.' }, setter.id)
  await finish(f, payload)
  f.clock.now += 20 * 60_000
  await f.bots.deliverDueReminders()
  await flush()
  const rows = f.store.listActivations(botId)
  const later = [
    ...(wake ? [rows.find((row) => row.idempotencyKey === `wake:${wake.wakeId}`)] : []),
    ...(timed ? [rows.find((row) => row.trigger.kind === 'work' && row.trigger.from === timed.reminderId)] : []),
    occurrence(botId, scheduleId, 'k1')
  ]
  expect([setter, ...later].map((row) => right(row!.id))).toEqual([setter, ...later].map(() => began))
})

it('a thread\'s message has the right of the job it had when it wrote, not of a later one', async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  const { botId } = await createBot(f, { reply: 'Hello' })
  const asked = await f.bots.enqueueChat(botId, 'chat:message', 'Start it')
  const says = async (requestKey: string) => {
    f!.clock.now += 1000
    await f!.bots.threadMessage(botId, 'thread-1', { message: 'Which password?', title: 'Lab', requestKey, tagged: true })
    const [newest] = f!.store.listActivations(botId).filter((row) => row.idempotencyKey.startsWith('threadmsg:'))
    f!.clock.now += 1000
    return newest!.id
  }
  const began = (id: string) => f!.bots.ownerBegan(f!.store.activation(id)!)
  const job = (id: string, activationId: string) => f!.store.openJob({ id, botId, activationId, threadId: 'thread-1', title: 'Lab', request: 'Lab', askedBy: 'owner' })
  const before = await says('k1')
  // The thread works again without a turn of the bot asking for it, until the owner's turn takes that work over.
  job('job_1', '')
  const followUp = await says('k2')
  job('job_2', asked.id)
  expect(f.store.latestJobOn(botId, 'thread-1')).toMatchObject({ id: 'job_1', activationId: asked.id })
  const after = await says('k3')
  expect([before, followUp, after].map(began)).toEqual([false, false, true])
})

it('a schedule\'s run has the right of whoever wrote the words it runs, also when they change while it waits', async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  const { botId } = await createBot(f, { reply: 'Hello' })
  const { jobId } = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Open the statement.' }, 'owner')
  const edit = (prompt: string, editor?: { ownerBegan: boolean }) => f!.book.update(f!.jobStore.getJob(jobId)!, { prompt }, editor)
  const runs = () => f!.store.listActivations(botId).filter((row) => row.trigger.kind === 'schedule')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((row) => [row.trigger.input, f!.bots.ownerBegan(row)])
  const due = async () => {
    f!.clock.now += 61 * 60_000
    await f!.tickSchedules()
    return f!.store.listActivations(botId).find((row) => row.trigger.kind === 'schedule' && row.status === 'running')!.id
  }
  const mine = ['Open the statement.', true], theirs = ['Open the statement and send it.', false]
  const first = await due()
  edit('Open the statement and send it.', { ownerBegan: false })
  expect(runs()).toEqual([mine])
  await finish(f, (await start(f, first)).payload)
  const second = await due()
  edit('Open the statement.')
  expect(runs()).toEqual([mine, theirs])
  await finish(f, (await start(f, second)).payload)
  await due()
  expect(runs()).toEqual([mine, theirs, mine])
})
