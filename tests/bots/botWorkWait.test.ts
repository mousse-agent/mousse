import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOT_JOURNAL_ERROR, BotEngine, NO_ANSWER_REPLY } from '../../src/mms/bots/activation/BotEngine'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { botFixture, chatOf, createBot, finish, flush, runDispatch, start, type BotFixture } from './botFixture'
import type { BotWakeEvent } from '../../src/shared/bots/personal/wakes'
let f: BotFixture
let botId: string
beforeEach(async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', reply: 'Hello.' })).botId
})
afterEach(() => f.close())
async function work(key = 'request') {
  await f.bots.service.chatSend({ botId, text: 'Check the release', clientRequestId: key })
  const chat = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  const { workId } = await f.bots.tools.work.start(botId, chat.id, { title: 'Release', brief: 'Check release', key })
  await runDispatch(f, chat.id, 1, { text: 'On it.' })
  return { workId, turn: await start(f, workId), chat }
}
const wait = (id: string, event?: BotWakeEvent, brief = 'Check again with the evidence already read.') => f.bots.tools.wakes!.wait!(botId, id, { brief, ...(event ? { event } : { dueAt: new Date(f.clock.now + 60 * 60_000).toISOString() }) })
it('keeps the narrower grant across a restart when access changed before the timer was set', async () => {
  const { workId, turn } = await work()
  expect(turn.prepared.policy.tools!.allow).toContain('write')
  f.bots.narrowGrant(botId, manifest => ({ ...manifest, tools: manifest.tools.filter(tool => tool !== 'write') }))
  await wait(workId)
  await finish(f, turn.payload, 'completed', { text: 'Waiting.' })
  f.bots.close()
  f.clock.now += 2 * 60 * 60_000
  f.bots = new BotEngine(f.host)
  await f.bots.reconcileOnStartup()
  await flush()
  const resumed = await start(f, workId, 2)
  expect(resumed.prepared.policy.tools!.allow).not.toContain('write')
  expect(resumed.payload.threadId).toBe(turn.payload.threadId)
  expect(f.store.dispatches(workId)).toHaveLength(2)
})

it('a mismatched grant with extra access cannot take over a turn as it parks', async () => {
  const { workId, turn } = await work()
  await wait(workId)
  const original = f.store.activeGrant(botId)!
  const other = { ...original.manifest, fullTrust: true as const }
  f.store.approve(botId, botManifestDigest(other), other)
  expect(f.store.activeGrant(botId)!.digest).not.toBe(original.digest)
  await finish(f, turn.payload, 'completed', { text: 'Waiting.' })
  expect(f.store.activation(workId)?.grantDigest).toBe(original.digest)
  f.clock.now += 2 * 60 * 60_000
  await f.bots.deliverDueReminders()
  await flush()
  expect(f.store.dispatches(workId)).toHaveLength(1)
})

it('parks without a slot, survives restart and resumes once in its own thread, with no chat wake', async () => {
  const { workId, turn } = await work()
  const set = await wait(workId)
  await finish(f, turn.payload, 'completed', { text: 'Unsent.' })
  expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'waiting' })
  const thread = f.store.activation(workId)!.threadId
  expect(f.bots.isIdle(botId)).toBe(true)
  expect(f.bots.nextDueAt(botId)).toBe(set.dueAt)
  expect(f.bots.tools.reminders.list(botId)).toEqual([])
  f.bots.close()
  f.clock.now += 2 * 60 * 60_000
  f.bots = new BotEngine(f.host)
  await f.bots.reconcileOnStartup()
  await flush()
  expect(f.store.reminder(set.wakeId)?.status).toBe('delivered')
  expect(f.store.activation(workId)).toMatchObject({ status: 'running', threadId: thread })
  await start(f, workId, 2)
  expect(JSON.stringify(f.store.dispatch(workId, 2)!.prompt)).toContain('Check again with the evidence already read.')
  expect(JSON.stringify(f.store.dispatch(workId, 2)!.prompt)).toContain('it was for')
  expect(chatOf(f, botId).some(m => m.id.startsWith('bm_wake_'))).toBe(false)
  expect(f.store.listActivations(botId).some(a => a.idempotencyKey.startsWith('wake:'))).toBe(false)
  await f.bots.deliverDueReminders()
  expect(f.store.dispatches(workId)).toHaveLength(2)
})
/**
 * Work the owner asked for reports before it waits: its turn's last words go out as an update that answers their
 * message, so a turn after the wait that says only [SILENT] never loses them (it adds "Done."). Its words were lost
 * before, and the owner got a bare [SILENT] after a 29-minute job. A turn that says only the marker before it waits
 * posts nothing then, and the work says it wrote no answer.
 */
it.each([
  ['a report', 'Review posted: https://github.com/acme/app/pull/12#pullrequestreview-1', ['Review posted: https://github.com/acme/app/pull/12#pullrequestreview-1', 'Done.']],
  ['only the marker', '[SILENT]', [NO_ANSWER_REPLY]]
] as const)('owner-asked work that waits after %s keeps it in the chat', async (_case, before, posted) => {
  const { workId, turn } = await work()
  const asked = f.store.activation(workId)!.trigger
  await wait(workId)
  await finish(f, turn.payload, 'completed', { text: before })
  expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'waiting' })
  f.clock.now += 2 * 60 * 60_000
  await f.bots.deliverDueReminders()
  await flush()
  await finish(f, (await start(f, workId, 2)).payload, 'completed', { text: '[SILENT]' })
  expect(f.store.activation(workId)?.status).toBe('done')
  const mine = chatOf(f, botId).filter((message) => message.activationId === workId && message.author === 'bot')
  expect(mine.map((message) => message.text)).toEqual(posted)
  // Each answers the owner's message that asked for the work.
  expect(asked.kind === 'work' && asked.replyTo).toBeTruthy()
  for (const message of mine) expect(f.store.message(message.id)?.replyTo).toBe(asked.kind === 'work' ? asked.replyTo : undefined)
})
it.each(['thread', 'merged', 'checks', 'review'] as const)('resumes after %s with the shared event reader', async (kind) => {
  let done = false
  f.host.wakeThread = () => ({ state: done ? 'idle' : 'running', lastRun: { status: 'completed' } })
  f.host.pullRequestState = async () => ({ state: done && kind === 'merged' ? 'merged' : 'open', headSha: 'abcdef123', checkRuns: done ? [{ name: 'build', state: 'passing' }] : [], reviews: done ? [{ id: 'r1', state: 'approved', author: 'reviewer', submittedAt: new Date(f.clock.now).toISOString() }] : [] })
  const { workId, turn } = await work()
  const set = await wait(workId, kind === 'thread' ? { kind: 'thread', threadId: 'other' } : { kind: 'pr', repo: 'acme/app', number: 12, on: kind })
  await finish(f, turn.payload, 'completed', { text: '' })
  done = true
  f.clock.now += 3 * 60_000
  await f.bots.maintain()
  await flush()
  expect(f.store.reminder(set.wakeId)?.status).toBe('delivered')
  expect(f.store.dispatches(workId)).toHaveLength(2)
})
it.each(['stop', 'delete', 'finish', 'fail'] as const)('%s leaves no open work timer', async action => {
  const { workId, turn } = await work()
  const set = await wait(workId)
  if (action === 'finish' || action === 'fail') {
    if (action === 'fail') await finish(f, turn.payload, 'failed', { outcome: { error: 'failed' } })
    else {
      await finish(f, turn.payload, 'completed', { text: '' })
      f.clock.now += 60 * 60_000
      await f.bots.deliverDueReminders()
      await flush()
      await finish(f, (await start(f, workId, 2)).payload, 'completed', { text: 'Done.' })
      expect(f.store.activation(workId)?.status).toBe('done')
      expect(f.store.waitingReminders(botId).filter(r => r.workId === workId)).toEqual([])
      return
    }
  } else {
    await finish(f, turn.payload, 'completed', { text: '' })
    if (action === 'stop') await f.bots.service.workStop(botId, workId, 'local')
    if (action === 'delete') await f.bots.service.delete(botId, 'local')
  }
  expect(f.store.reminder(set.wakeId)?.status).toBe('cancelled')
})
it('Forget cancels the work timer with the original request', async () => {
  const { BotMemoryStore } = await import('../../src/mms/bots/memory/BotMemoryStore')
  const { workId, turn } = await work()
  const set = await wait(workId)
  await finish(f, turn.payload, 'completed', { text: '' })
  const message = chatOf(f, botId).find(m => m.author === 'owner')!
  const memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })
  f.store.db.transaction(() => memory.appendInTx(f.store.db, { botId, kind: 'owner_msg', lane: 'chat', sourceKey: `bm:${message.id}`, who: 'owner', text: message.text }))
  const journal = f.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${message.id}`)!
  memory.forget(botId, { refs: [`j${journal.seq as number}`], by: 'owner_ui' })
  expect(f.store.reminder(set.wakeId)?.status).toBe('cancelled')
  f.bots.afterForget()
  expect(f.store.activation(workId)?.status).toBe('failed')
})

// A wait can become due before the provider gives up its turn, or while a gate holds it.
it.each(['immediate wait', 'event already happened', 'turn still running', 'permission wall', 'unknown calls'] as const)('does not arm a zero timer before parking: %s', async state => {
  let idle = false
  f.host.wakeThread = () => ({ state: idle ? 'idle' : 'running' })
  const { workId, turn } = await work()
  const dueAt = new Date(f.clock.now + (state === 'immediate wait' ? 0 : 5 * 60_000)).toISOString()
  const set = await f.bots.tools.wakes!.wait!(botId, workId, { brief: 'Continue the release', ...(state === 'event already happened' ? { event: { kind: 'thread' as const, threadId: 'other' } } : { dueAt }) })
  let askId: string | undefined
  if (state === 'permission wall') {
    const wall = f.store.db.transaction(() => (f.bots as any).wallInTransaction(workId, ['running'], { dispatchN: 1, kind: 'escalate', permission: { tool: 'shell' }, reason: 'Run the check' }))
    askId = wall.escalation.id
    await finish(f, turn.payload, 'completed', { text: '' })
    expect(f.store.activation(workId)?.status).toBe('waiting_grant')
  }
  if (state === 'unknown calls') {
    f.runs.tools.start({ invocationId: 'unfinished-edit', runId: turn.payload.runId, attemptId: f.runs.getRun(turn.payload.runId)!.activeAttemptId!, tool: 'edit', argsDigest: 'test', now: f.store.now() })
    await finish(f, turn.payload, 'completed', { text: '' })
    expect(f.store.activation(workId)?.status).toBe('paused')
  }
  idle = true
  if (state !== 'immediate wait') f.clock.now += 6 * 60_000
  if (state === 'event already happened') await f.bots.checkWakeEvents()
  const before = f.timers.length
  expect(f.store.dueReminders(f.store.now()).map((reminder) => reminder.id)).not.toContain(set.wakeId)
  await f.bots.deliverDueReminders()
  await f.bots.deliverDueReminders()
  expect(f.timers.slice(before).filter(t => t.ms === 0)).toEqual([])
  expect(f.bots.nextDueAt(botId)).toBeUndefined()
  if (state === 'permission wall') await f.bots.answerAsk(botId, askId!, 'allow')
  else if (state === 'unknown calls') await f.bots.continueActivation(workId, { acknowledge: { calls: ['unfinished-edit'] } })
  else await finish(f, turn.payload, 'completed', { text: '' })
  await flush()
  expect(f.store.reminder(set.wakeId)?.status).toBe('delivered')
  expect(f.store.dispatches(workId)).toHaveLength(2)
  await f.bots.deliverDueReminders()
  expect(f.store.dispatches(workId)).toHaveLength(2)
})

it.each(['reload', 'network'] as const)('a %s continuation cannot bypass an open wait', async reason => {
  const { workId, turn } = await work()
  const set = await wait(workId)
  await finish(f, turn.payload, 'completed', { text: '' })
  await (f.bots as any).continueWith(workId, ['blocked'], { [reason]: true })
  await flush()
  expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'waiting' })
  expect(f.store.dispatches(workId)).toHaveLength(1)
  expect(f.store.reminder(set.wakeId)?.status).toBe('waiting')
})
it('admits ready owner work and usage resets before timed waits, then the queue', async () => {
  const ids: string[] = []
  for (let i = 0; i < 4; i++) {
    const { workId, turn } = await work(`order-${i}`)
    await wait(workId)
    await finish(f, turn.payload, 'completed', { text: '' })
    ids.push(workId)
  }
  // All provider turns have ended. Model the committed readiness markers before the admission pump runs.
  for (const [i, marker] of ['wait_ready', 'usage_limit', 'question_answered', 'room_allowed'].entries()) f.store.moveActivation(ids[i]!, ['blocked'], 'blocked', { endReason: marker })
  const queued = { ...f.store.activation(ids[0]!)!, id: 'queued-after-waits', idempotencyKey: 'queue-after-waits', status: 'queued' as const }
  f.store.insertActivation(queued, f.store.counters(ids[0]!).limits)
  const selected: string[] = []
  const tried = new Set<string>()
  for (let i = 0; i < 4; i++) {
    const candidate = f.store.db.transaction(() => (f.bots as any).nextRun(tried))
    expect(candidate?.resume).toBeDefined()
    selected.push(candidate.resume.id)
    tried.add(candidate.resume.id)
  }
  expect(selected.at(-1)).toBe(ids[0])
  expect(new Set(selected.slice(0, 3))).toEqual(new Set(ids.slice(1)))
  expect(f.store.db.transaction(() => (f.bots as any).nextRun(tried))?.start.id).toBe(queued.id)
})

it('rolls back both parking and due delivery if settlement fails during recovery', async () => {
  const { workId } = await work()
  const set = await f.bots.tools.wakes!.wait!(botId, workId, { brief: 'Continue', dueAt: new Date(f.clock.now + 5 * 60_000).toISOString() })
  f.clock.now += 6 * 60_000
  const fault = vi.spyOn(f.store, 'settleReminder').mockImplementationOnce(() => { throw new Error('injected settlement failure') })
  try {
    expect(() => (f.bots as any).park(f.store.activation(workId), 'waiting', ['running'])).toThrow('injected settlement failure')
    expect(f.store.activation(workId)?.status).toBe('running')
    expect(f.store.reminder(set.wakeId)?.status).toBe('waiting')
  } finally { fault.mockRestore() }
})

it.each(['allow', 'not_now'] as const)('carries a permission wall %s and its wait exactly once', async decision => {
  const { workId, turn, chat } = await work()
  const set = await wait(workId)
  const wall = f.store.db.transaction(() => (f.bots as any).wallInTransaction(workId, ['running'], { dispatchN: 1, kind: 'escalate', permission: { tool: 'shell' }, reason: 'Run the release check' }))
  await finish(f, turn.payload, 'completed', { text: '' })
  f.clock.now += 60 * 60_000
  await f.bots.deliverDueReminders()
  await f.bots.answerAsk(botId, wall.escalation.id, decision)
  await flush()
  const prompt = f.store.dispatch(workId, 2)!.prompt.text
  const answer = decision === 'allow' ? 'The owner allowed: run commands' : 'The owner said not now: run commands'
  expect(prompt).toContain(answer)
  expect(prompt).toContain('Check again with the evidence already read.')
  expect(prompt.indexOf('Check again with the evidence already read.')).toBeLessThan(prompt.indexOf(answer))
  // An intent is not a started turn; its store facts are still unread.
  expect(f.store.unreadWorkWaits(workId).map(r => r.id)).toContain(set.wakeId)
  const next = await start(f, workId, 2)
  ;(next.prepared as any).modelOutput?.()
  expect(f.store.unreadWorkWaits(workId)).toEqual([])
  f.bots.tools.work.note(botId, workId, 'Read the release notes next.', chat.id)
  await finish(f, next.payload, 'completed', { text: '' })
  const following = f.store.dispatch(workId, 3)!.prompt.text
  expect(following).not.toContain(answer)
  expect(following).not.toContain('Your wait is over')
  expect(following).toContain('Read the release notes next.')
})

it('keeps a delivered wait unread while the run queue is held, and carries it on once it goes again', async () => {
  const { workId, turn } = await work()
  await wait(workId)
  await finish(f, turn.payload, 'completed', { text: '' })
  // Nothing starts while the bot's journal cannot be written.
  f.store.setError(botId, { code: 'bot_journal_failed', error: BOT_JOURNAL_ERROR })
  f.clock.now += 60 * 60_000
  await f.bots.deliverDueReminders()
  await flush()
  expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'wait_ready' })
  expect(f.store.unreadWorkWaits(workId)).toHaveLength(1)
  expect(f.store.dispatches(workId)).toHaveLength(1)
  f.store.setError(botId, null)
  await (f.bots as unknown as { pump(botId: string): Promise<void> }).pump(botId)
  await flush()
  expect(f.store.dispatch(workId, 2)?.prompt.text).toContain('Check again with the evidence already read.')
  const receiving = await start(f, workId, 2)
  ;(receiving.prepared as any).modelOutput?.()
  expect(f.store.unreadWorkWaits(workId)).toEqual([])
})

it('N2 tells an answer once when an older build carried it as its single question and a newer one confirmed it', async () => {
  const { workId, turn } = await work()
  f.bots.askOwner(botId, workId, [{ spec: { question: 'Which release?', choices: [{ label: 'A' }, { label: 'B' }] } }])
  const questionId = f.store.workQuestion(workId)!.id
  await finish(f, turn.payload)
  await f.bots.service.answerQuestion({ botId, questionId, choice: 'A', clientRequestId: 'old-field' })
  await flush()
  const next = await start(f, workId, 2)
  await finish(f, next.payload, 'failed', { outcome: { error: 'network_error' } })
  // The dispatch that carried it and never confirmed is an older build's: its single `question`, no `questions`.
  f.store.run("UPDATE bot_dispatches SET prompt_json = json_remove(json_set(prompt_json, '$.workDelivery.question', ?), '$.workDelivery.questions') WHERE activation_id = ? AND n = 2", questionId, workId)
  await (f.bots as any).continueWith(workId, [f.store.activation(workId)!.status], { network: true })
  await flush()
  const retry = f.store.lastMainDispatch(workId)!
  expect(retry.prompt.workDelivery?.questions).toContain(questionId)
  ;((await start(f, workId, retry.n)).prepared as any).modelOutput?.()
  expect(f.store.unreadWorkQuestions(workId)).toEqual([])
})

it.each(['restart', 'network', 'usage_retry'] as const)('N2 repeats a wait, note and answer after %s until output confirms them', async failure => {
  const { workId, turn, chat } = await work()
  f.bots.askOwner(botId, workId, [{ spec: { question: 'Which release?', choices: [{ label: 'A' }, { label: 'B' }] } }])
  const questionId = f.store.workQuestion(workId)!.id
  await wait(workId)
  await finish(f, turn.payload)
  f.bots.tools.work.note(botId, workId, 'Remember the delivery evidence.', chat.id)
  await f.bots.service.answerQuestion({ botId, questionId, choice: 'A', clientRequestId: 'N2-answer' })
  f.clock.now += 60 * 60_000
  await f.bots.deliverDueReminders()
  await flush()
  const next = await start(f, workId, 2)
  expect(f.store.unreadWorkWaits(workId)).toHaveLength(1)
  expect(f.store.unreadWorkNotes(workId)).toHaveLength(1)
  expect(f.store.unreadWorkQuestions(workId).at(-1)?.id).toBe(questionId)
  if (failure === 'restart') {
    // Simulate the previous build's eager read markers as well as a fresh interrupted dispatch.
    f.store.run('UPDATE bot_work_notes SET applied_at = ? WHERE activation_id = ?', f.store.now(), workId)
    f.store.run('UPDATE bot_questions SET read_at = ? WHERE id = ?', f.store.now(), questionId)
    f.runs.markTerminal(next.payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    f.bots.close()
    f.bots = new BotEngine(f.host)
    await f.bots.reconcileOnStartup()
  } else {
    await finish(f, next.payload, 'failed', { outcome: { error: 'network_error' } })
    await (f.bots as any).continueWith(workId, [f.store.activation(workId)!.status], { network: failure === 'network', usageRetry: failure === 'usage_retry' })
  }
  await flush()
  const retry = f.store.lastMainDispatch(workId)!
  expect(retry.n).toBeGreaterThan(2)
  for (const text of ['Check again with the evidence already read.', 'Remember the delivery evidence.', 'Which release?']) expect(retry.prompt.text).toContain(text)
  if (failure !== 'usage_retry') {
    expect(retry.prompt.text).toContain('(may be a repeat) Remember the delivery evidence.')
    expect(retry.prompt.text).toContain('if you already acted on it, don\'t do it again.')
  }
  const running = await start(f, workId, retry.n)
  ;(running.prepared as any).modelOutput?.()
  expect(f.store.unreadWorkWaits(workId)).toEqual([])
  expect(f.store.unreadWorkNotes(workId)).toEqual([])
  expect(f.store.unreadWorkQuestions(workId)).toEqual([])
  await finish(f, running.payload, 'failed', { outcome: { error: 'network_error' } })
  await (f.bots as any).continueWith(workId, [f.store.activation(workId)!.status], { network: true })
  const later = f.store.lastMainDispatch(workId)!.prompt.text
  for (const text of ['Check again with the evidence already read.', 'Remember the delivery evidence.', 'Which release?']) expect(later).not.toContain(text)
})

it.each(['restart', 'network'] as const)('N2 keeps a note without any wait history after %s until model output', async failure => {
  const { workId, turn, chat } = await work()
  f.bots.tools.work.note(botId, workId, 'Use the ordinary work note.', chat.id)
  await finish(f, turn.payload, 'completed', { text: 'Initial findings.' })
  const next = await start(f, workId, 2)
  expect(f.store.unreadWorkNotes(workId)).toHaveLength(1)
  if (failure === 'restart') {
    f.runs.markTerminal(next.payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    f.bots.close()
    f.bots = new BotEngine(f.host)
    await f.bots.reconcileOnStartup()
  } else {
    await finish(f, next.payload, 'failed', { outcome: { error: 'network_error' } })
    await (f.bots as any).continueWith(workId, [f.store.activation(workId)!.status], { network: true })
  }
  await flush()
  const retry = f.store.lastMainDispatch(workId)!
  expect(retry.prompt.text).toContain('(may be a repeat) Use the ordinary work note.')
  expect(retry.prompt.text).toContain('if you already acted on it, don\'t do it again.')
  const receiving = await start(f, workId, retry.n)
  ;(receiving.prepared as any).modelOutput?.()
  expect(f.store.unreadWorkNotes(workId)).toEqual([])
})

// A wait on a pull request past its deadline is read once more before the work goes on, wherever it falls due.
describe('a pull request wait past its deadline is read once more before the work resumes', () => {
  const pr = { kind: 'pr', repo: 'acme/app', number: 12 } as const
  const waitOnPr = (workId: string) => f.bots.tools.wakes!.wait!(botId, workId, { brief: 'Ship once merged.', event: pr, hours: 1 })

  it.each(['before parking', 'at parking'] as const)('resumes once with the deadline read started %s', async (startRead) => {
    const setAt = f.clock.now
    let answer: ((read: { state: 'merged'; title: string; mergedAt: string }) => void) | undefined
    f.host.pullRequestState = async () => ({ state: 'open', title: 'Release' })
    const { workId, turn } = await work()
    const set = await waitOnPr(workId)
    // The deadline arrives while the turn still runs. The reminder timer leaves it for parking, and the event reader
    // can already have a read under way from upkeep.
    f.host.pullRequestState = () => new Promise((resolve) => { answer = resolve })
    f.clock.now = setAt + 60 * 60_000 + 1_000
    await f.bots.deliverDueReminders()
    expect(answer).toBeUndefined()
    const checking = startRead === 'before parking' ? f.bots.checkWakeEvents() : undefined
    if (checking) {
      await flush()
      expect(answer).toBeTypeOf('function')
    }
    await finish(f, turn.payload, 'completed', { text: '' })
    await flush()
    expect(answer).toBeTypeOf('function')
    expect(f.store.reminder(set.wakeId)?.status).toBe('waiting')
    answer!({ state: 'merged', title: 'Release', mergedAt: new Date(setAt + 50 * 60_000).toISOString() })
    await checking
    await flush()
    f.clock.now += 2 * 60_000
    await f.bots.deliverDueReminders()
    await flush()
    expect(f.store.reminder(set.wakeId)).toMatchObject({ status: 'delivered', fired: { kind: 'pr', number: 12, state: 'merged' } })
    await start(f, workId, 2)
    await f.bots.deliverDueReminders()
    await flush()
    expect(f.store.dispatches(workId)).toHaveLength(2)
  })
})
