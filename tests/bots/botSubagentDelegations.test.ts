/**
 * A bot's work subagents run as delegations of the run database (Run DB v29), through the bot port: the run database owns
 * their lifecycle and lineage, bots.db their place on the work's counts and spend (`bot_subagent_runs`, v15). Each
 * holds room on the work's spend before its turn can be dispatched, is charged once (up to when it was last known alive)
 * whatever crashes in between, reaches its work only through the bot port (acknowledged once recorded, told to the work's
 * next model step once), and holds no more than the work did when it started, checked again right before it binds.
 *
 * Restarts are real: both databases close and open again, the run engine boots (a new daemon epoch) and then the bots.
 */
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { botInstructions } from '../../src/mms/bots/instructions'
import { BOTS_MIGRATIONS } from '../../src/mms/bots/store/BotStore'
import { BotSpendScope } from '../../src/mms/bots/store/scopes'
import { budgetLimitsOf, RunCounterBook } from '../../src/mms/harness/budget'
import { RUN_MIGRATIONS } from '../../src/mms/run/db/migrations'
import { wakeThreads } from '../../src/mms/run/delegation/wake'
import { BOT_TOOLS, subagentData } from '../../src/mms/run/mcp/appTools/bots'
import type { BotTurnPayload } from '../../src/mms/run/types'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { PI_TEST_CAPABILITIES } from '../support/piStub'
import type { NormalisedCall } from '../../src/shared/bots/personal/authority'
import { botFixture, createBot, finish, flush, start, startSubagent, subagentRuns, type BotFixture } from './botFixture'

const app = (tool: string): NormalisedCall => ({ kind: 'app', tool, args: {} })

describe('a bot\'s work subagents as delegations', () => {
  let f: BotFixture
  let botId: string

  beforeEach(async () => {
    f = botFixture()
    f.host.instructions = (bot) => botInstructions(bot)
    await f.bots.reconcileOnStartup()
    botId = (await createBot(f, { name: 'Pip', description: 'Look things up for me.', reply: 'Hello.' })).botId
  })
  afterEach(() => {
    vi.restoreAllMocks()
    f.close()
  })

  async function work(id: string) {
    const activation = await f.bots.activate({ botId, input: 'Compare three vacuum cleaners.', clientRequestId: id })
    return { id: activation.id, ...(await start(f, activation.id)) }
  }

  const ledger = (activationId: string) => f.store.subagentRuns(activationId)
  const turnStart = (runId: string) => f.outbox.listForRun(runId).find((effect) => effect.kind === 'turn.start')!
  const openHolds = (activationId: string) => f.store.all('SELECT id FROM bot_spend_reservations WHERE activation_id = ? AND settled_at IS NULL ORDER BY id', activationId).map((row) => String(row.id))
  /** The budget the runtime runs a turn under, handed over as the orchestrator and the gateway hand it (`startTurn`). */
  const runtimeBudget = (book: RunCounterBook, turn: { payload: BotTurnPayload; prepared: PreparedBotTurn }) =>
    book.acquire(turn.payload.runId, budgetLimitsOf(turn.prepared.policy) ?? {}, turn.prepared.runtimeCounters ?? turn.prepared.authority.counters, { spend: turn.prepared.authority.spend! }).budget
  const request = { inputBound: 1_000, wireCap: 100, floor: 64, price: { input: 0, output: 0 } }

  it('siblings started at once each hold room on the work\'s spend before any turn is dispatched; one with no room never starts, and the runtimes draw on their own holds', async () => {
    f.bots.narrowGrant(botId, (manifest) => ({ ...manifest, budget: { ...manifest.budget, maxInputTokens: 10_000 } }))
    const job = await work('w1')
    const subagents = job.prepared.authority.subagents!
    const started = await Promise.all(['Prices', 'Reviews', 'Stock'].map((title) => subagents.start({ title, brief: `Find the ${title.toLowerCase()}.` })))
    for (const answer of started) expect(answer).toHaveProperty('started')
    const [first, second, third] = subagentRuns(f, job.id)
    // Two holds fit under the cap, each made as its delegation committed: none of the turns is dispatched yet.
    expect(openHolds(job.id)).toEqual([`subagent:${first}`, `subagent:${second}`].sort())
    for (const runId of [first!, second!, third!]) expect(turnStart(runId).status).toBe('pending')
    // The third finds no room when its turn comes: it does not start.
    const late = turnStart(third!).payload as BotTurnPayload
    await f.bots.refresh(late)
    expect(f.bots.prepare(late)).toMatchObject({ code: 'bot_spend_exhausted' })
    // The runtimes reserve on the scope their turn hands over, against the same cap. Each request draws on its own run's
    // hold and takes its place: 5,000 fits beside the sibling's hold of 4,096, then 4,900 beside that 5,000. Counting the
    // requester's own hold as well would refuse both.
    const book = new RunCounterBook()
    const a = runtimeBudget(book, await startSubagent(f, first!))
    const b = runtimeBudget(book, await startSubagent(f, second!))
    expect(a.reserve({ ...request, inputBound: 5_000 })).toMatchObject({ ok: true })
    expect(openHolds(job.id).filter((id) => id.startsWith('subagent:'))).toEqual([`subagent:${second}`])
    expect(b.reserve({ ...request, inputBound: 4_900 })).toMatchObject({ ok: true })
    expect(openHolds(job.id).filter((id) => id.startsWith('subagent:'))).toEqual([])
  })

  it.each([
    ['a restart', true],
    ['its turn ending', false]
  ])('a subagent\'s hold whose release fails (bots.db locked) at %s is let go by the next upkeep pass, and never charged', async (_name, restart) => {
    const job = await work('w1')
    await job.prepared.authority.subagents!.start({ title: 'Prices', brief: 'Find the prices.' })
    const [childRun] = subagentRuns(f, job.id)
    const child = await startSubagent(f, childRun!)
    const committed = () => f.store.get('SELECT committed_input AS input, committed_output AS output, committed_usd_micros AS usd FROM bot_spend WHERE activation_id = ?', job.id)
    const before = committed()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    // Every release of the hold fails while bots.db is locked.
    const settle = BotSpendScope.prototype.settle
    const locked = vi.spyOn(BotSpendScope.prototype, 'settle').mockImplementation(function (this: BotSpendScope, id, outcome) {
      if (id.startsWith('subagent:')) throw new Error('database is locked')
      return settle.call(this, id, outcome)
    })
    if (restart) await f.restart({ crashed: true })
    else {
      f.runs.markTerminal(childRun!, 'completed', undefined, { resultText: 'Prices: 199.' })
      f.bots.settle(child.payload, { text: 'Prices: 199.' })
      await flush()
    }
    expect(openHolds(job.id)).toEqual([`subagent:${childRun}`])
    expect(committed()).toEqual(before)
    // bots.db is free again: the next pass lets it go, and nothing of it is charged.
    locked.mockRestore()
    await f.bots.maintain()
    expect(openHolds(job.id)).toEqual([])
    expect(committed()).toEqual(before)
  })

  it.each([
    ['a crash', { crashed: true }, 4_000],
    ['a clean shutdown', { crashed: false }, 5_000]
  ])('a subagent cut off by %s is charged up to when it was last known alive, not for the hour Mousse was down', async (_name, how, used) => {
    const job = await work('w1')
    await job.prepared.authority.subagents!.start({ title: 'Prices', brief: 'Find the prices.' })
    const [childRun] = subagentRuns(f, job.id)
    await startSubagent(f, childRun!)
    f.clock.now += 4_000
    f.runs.heartbeat(childRun!)
    f.clock.now += 1_000
    await f.restart({ ...how, down: 3_600_000 })
    expect(f.runs.getRun(childRun!)).toMatchObject({ status: 'interrupted', outcome: { interruptedBy: 'daemon_restart' } })
    expect(f.store.subagentRun(job.id, childRun!)).toMatchObject({ usedMs: used, chargedAt: expect.any(String) })
    const charged = f.store.counters(job.id).activeMs
    await f.restart()
    expect(f.store.counters(job.id).activeMs).toBe(charged)
  })

  it('a crash between the run database\'s commit and the reservation: the restart reserves it from its turn, it never runs, and its work hears it stopped', async () => {
    const job = await work('w1')
    vi.spyOn(f.store, 'reserveSubagentRun').mockImplementationOnce(() => { throw new Error('bots.db is locked') })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await job.prepared.authority.subagents!.start({ title: 'Prices', brief: 'Find the prices.' })).toHaveProperty('started')
    const [childRun] = subagentRuns(f, job.id)
    expect(f.store.subagentRun(job.id, childRun!)).toBeUndefined()
    await f.restart({ crashed: true })
    expect(f.store.subagentRun(job.id, childRun!)).toMatchObject({ spec: { title: 'Prices' }, startedAt: null, chargedAt: null, outcome: 'stopped', deliveredAt: expect.any(String) })
    // Its run ended at the boot, never having started.
    expect(f.runs.getRun(childRun!)).toMatchObject({ status: expect.stringMatching(/^(cancelled|interrupted)$/) })
    expect(f.runs.getRun(childRun!)!.startedAt).toBeFalsy()
    expect(openHolds(job.id)).toEqual([])
    const charged = f.store.counters(job.id).activeMs
    await f.restart()
    expect(f.store.counters(job.id).activeMs).toBe(charged)
  })

  it('a result while the work\'s turn runs reaches the work\'s next model step once; the work\'s thread is never woken or steered', async () => {
    const job = await work('w1')
    const steer = job.prepared.steer!
    steer.attached()
    const subagents = job.prepared.authority.subagents!
    await subagents.start({ title: 'Prices', brief: 'Find the prices.' })
    const child = await startSubagent(f, subagentRuns(f, job.id)[0]!)
    expect(steer.peek()).toBeUndefined()
    f.runs.markTerminal(child.payload.runId, 'completed', undefined, { resultText: 'Prices: 199, 249.' })
    // Rule 4 leaves it for the bot port.
    expect(wakeThreads(f.runs.store, f.outbox, () => PI_TEST_CAPABILITIES, new Date(f.clock.now).toISOString())).toMatchObject({ wakes: [], steers: [] })
    f.runs.deliverBotResults()
    await flush()
    // The next step the model takes carries it.
    expect(steer.peek()).toContain('Your subagent "Prices" finished')
    const taken = steer.take()!
    expect(taken.text).toContain('Your subagent "Prices" finished')
    steer.accepted(taken.token)
    expect(steer.peek()).toBeUndefined()
    // Told once the turn that took it in settles, not before.
    expect(f.store.subagentRun(job.id, child.payload.runId)).toMatchObject({ outcome: 'done', deliveredAt: expect.any(String), toldAt: null })
    expect(f.runs.inbox.listPending(job.payload.threadId)).toEqual([])
    expect(f.runs.store.listRuns(job.payload.threadId)).toHaveLength(1)
    await finish(f, job.payload, 'completed', { text: 'Done.' })
    expect(f.store.subagentRun(job.id, child.payload.runId)!.toldAt).toEqual(expect.any(String))
  })

  it('a subagent that ends after its work\'s turn ended is recorded with no settle from its executor, and the work moves on to done; no wake turn starts on its thread', async () => {
    const job = await work('w1')
    await job.prepared.authority.subagents!.start({ title: 'Slow', brief: 'Take your time.' })
    const slow = await startSubagent(f, subagentRuns(f, job.id)[0]!)
    await finish(f, job.payload, 'completed', { text: 'Here is what I found.' })
    expect(f.store.activation(job.id)!.status).toBe('running')
    f.runs.markTerminal(slow.payload.runId, 'interrupted', { interruptedBy: 'user' })
    expect(wakeThreads(f.runs.store, f.outbox, () => PI_TEST_CAPABILITIES, new Date(f.clock.now).toISOString())).toMatchObject({ wakes: [], steers: [] })
    f.runs.deliverBotResults()
    await flush()
    expect(f.store.subagentRun(job.id, slow.payload.runId)).toMatchObject({ outcome: 'stopped', deliveredAt: expect.any(String) })
    expect(f.store.activation(job.id)!.status).toBe('done')
    expect(f.runs.store.listRuns(job.payload.threadId)).toHaveLength(1)
    expect(f.runs.inbox.listPending(job.payload.threadId)).toEqual([])
  })

  it('a crash right after bots.db recorded the delivery and before the inbox row was acknowledged: delivered again, and the work is told once', async () => {
    const job = await work('w1')
    await job.prepared.authority.subagents!.start({ title: 'Prices', brief: 'Find the prices.' })
    const child = await startSubagent(f, subagentRuns(f, job.id)[0]!)
    const real = f.store.recordSubagentDelivery.bind(f.store)
    vi.spyOn(f.store, 'recordSubagentDelivery').mockImplementationOnce((...args) => {
      real(...args)
      throw new Error('the process died')
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await finish(f, child.payload, 'completed', { text: 'Prices: 199.' })
    expect(f.store.subagentRun(job.id, child.payload.runId)).toMatchObject({ deliveredAt: expect.any(String), toldAt: null })
    expect(f.runs.inbox.listPending(job.payload.threadId)).toHaveLength(1)
    await f.restart({ crashed: true })
    f.runs.deliverBotResults()
    await flush()
    expect(f.runs.inbox.listPending(job.payload.threadId)).toEqual([])
    expect(f.runs.delegations.getByChildRun(child.payload.runId)!.status).toBe('acknowledged')
    // The work's turn was cut off by the crash; its next turn hears of it once, and its steer does not repeat it.
    const next = f.store.dispatches(job.id).filter((dispatch) => dispatch.kind !== 'subagent').at(-1)!
    expect(next.n).toBeGreaterThan(1)
    const again = await start(f, job.id, next.n)
    expect(again.prepared.prompt.match(/"Prices"/g)).toHaveLength(1)
    expect(again.prepared.prompt).toContain('ended since you last looked')
    again.prepared.steer!.attached()
    expect(again.prepared.steer!.peek()).toBeUndefined()
    expect(f.store.subagentRun(job.id, child.payload.runId)!.toldAt).toEqual(expect.any(String))
  })

  it('a Stop of the work while bots.db is locked leaves its subagent\'s result pending; it is delivered once bots.db opens', async () => {
    const job = await work('w1')
    await job.prepared.authority.subagents!.start({ title: 'Prices', brief: 'Find the prices.' })
    const child = await startSubagent(f, subagentRuns(f, job.id)[0]!)
    const record = vi.spyOn(f.store, 'recordSubagentDelivery').mockImplementation(() => { throw new Error('bots.db is locked') })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await finish(f, child.payload, 'completed', { text: 'Prices: 199.' })
    const [row] = f.runs.inbox.listPending(job.payload.threadId)
    expect(row).toMatchObject({ kind: 'child_result' })
    f.runs.stopSubtree({ threadId: job.payload.threadId, reason: 'user', clientRequestId: 'stop-1' })
    await flush()
    expect(f.runs.inbox.get(row!.inboxId)!.status).toBe('pending')
    expect(f.store.subagentRun(job.id, child.payload.runId)!.deliveredAt).toBeNull()
    record.mockRestore()
    expect(f.runs.deliverBotResults()).toEqual([row!.inboxId])
    expect(f.runs.inbox.get(row!.inboxId)!.status).toBe('acknowledged')
    expect(f.store.subagentRun(job.id, child.payload.runId)).toMatchObject({ outcome: 'done', deliveredAt: expect.any(String) })
  })

  it('an upgrade from Run DB v28 and bots.db v14 with work in flight: both migrate, the older subagent settles once, and new subagents run as delegations', async () => {
    const job = await work('w1')
    const spec = { title: 'Prices', brief: 'Find the prices.', selection: { instanceId: 'pi:openrouter', model: 'some/model' } }
    f.store.insertDispatch({ activationId: job.id, n: 2, kind: 'subagent', mainN: 1, clientRequestId: `${job.id}:s2`, threadId: 'legacy-sub', prompt: { text: 'Find the prices.', subagent: spec } as never, policyDigest: f.store.activation(job.id)!.grantDigest })
    const sent = await f.runs.dispatch({ kind: 'send', threadId: 'legacy-sub', clientRequestId: `${job.id}:s2:run`, source: 'bot' })
    if (sent.status !== 'accepted') throw new Error('rejected')
    f.runs.markStarting(sent.runId)
    f.runs.markRunning(sent.runId)
    f.store.run('UPDATE bot_dispatches SET run_id = ?, started_at = ? WHERE activation_id = ? AND n = 2', sent.runId, f.clock.now, job.id)
    f.clock.now += 2_000
    f.runs.heartbeat(sent.runId)
    // The files as the previous build left them: Run DB v28 (no bot columns on delegations) and bots.db v14.
    const previous = new DatabaseSync(':memory:')
    for (const migration of RUN_MIGRATIONS.filter((entry) => entry.version <= 28)) previous.exec(migration.sql)
    const previousBots = new DatabaseSync(':memory:')
    for (const migration of BOTS_MIGRATIONS.filter((entry) => entry.version <= 14)) previousBots.exec(migration.sql)
    // Every table too: a later migration the rewind below does not undo shows here, not as a failed migration at boot.
    const tables = (db: DatabaseSync) => db.prepare('SELECT name FROM sqlite_master WHERE type = \'table\' AND name NOT IN (\'run_schema_migrations\') AND name NOT LIKE \'sqlite_%\' ORDER BY name').all()
    const shape = (db: DatabaseSync) => ({
      tables: tables(db),
      columns: db.prepare('SELECT name, type, "notnull", dflt_value FROM pragma_table_info(\'delegations\') ORDER BY cid').all(),
      // Every index: one a later migration adds and the rewind leaves behind fails that migration at boot.
      indexes: db.prepare('SELECT name FROM sqlite_master WHERE type = \'index\' AND name NOT LIKE \'sqlite_%\' ORDER BY name').all()
    })
    await f.restart({
      crashed: true,
      whileDown: (paths) => {
        const run = new DatabaseSync(paths.runDb)
        run.exec(`DROP TABLE queue_messages;
          CREATE TABLE queue_commands(command_key TEXT PRIMARY KEY, thread_id TEXT NOT NULL, intent TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','effects_pending','applied','failed')), result TEXT, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TEXT NOT NULL, applied_at TEXT) STRICT;
          CREATE INDEX queue_commands_thread_status ON queue_commands(thread_id, status); DELETE FROM run_schema_migrations WHERE version = 37;
          DROP INDEX thread_events_thread_type_run; DROP INDEX inbox_child_result_delegation; DELETE FROM run_schema_migrations WHERE version = 36;
          DROP INDEX runs_non_terminal; DROP INDEX inbox_pending; DROP INDEX inbox_delivered_effect; DROP INDEX tool_invocations_started; DELETE FROM run_schema_migrations WHERE version = 35;
          ALTER TABLE daemon_epochs DROP COLUMN end_cause; DELETE FROM run_schema_migrations WHERE version = 34;
          ALTER TABLE remote_subagents DROP COLUMN read_only; DELETE FROM run_schema_migrations WHERE version = 33;
          DROP TABLE remote_held_sends; DELETE FROM run_schema_migrations WHERE version = 32;
          DROP TABLE agent_chain_holds; DROP TABLE agent_chains; DELETE FROM run_schema_migrations WHERE version = 31;
          DROP TABLE tree_revisions; DELETE FROM run_schema_migrations WHERE version = 30;
          DROP INDEX delegations_by_root_activation; DROP INDEX delegations_child_run;
          ALTER TABLE delegations DROP COLUMN bot_id; ALTER TABLE delegations DROP COLUMN root_activation_id;
          ALTER TABLE delegations DROP COLUMN bot_access; ALTER TABLE delegations DROP COLUMN bot_read_only;
          DELETE FROM run_schema_migrations WHERE version = 29; PRAGMA user_version = 28;`)
        expect(shape(run)).toEqual(shape(previous))
        run.close()
        const bots = new DatabaseSync(paths.botsDb)
        bots.exec(`DROP TRIGGER bot_message_send_tombstone; DROP TABLE bot_send_tombstones; DELETE FROM run_schema_migrations WHERE version = 24;
          ALTER TABLE bot_reminders DROP COLUMN exchange; DELETE FROM run_schema_migrations WHERE version IN (21, 22, 23); DROP TABLE bot_file_access; DELETE FROM run_schema_migrations WHERE version = 20; DROP TABLE bot_sandbox; DELETE FROM run_schema_migrations WHERE version = 19; DROP TABLE bot_owner_ask_launches; DROP TABLE bot_owner_asks;
          DROP INDEX bot_jobs_open_by_owner_ask; ALTER TABLE bot_jobs DROP COLUMN owner_ask_id;
          ALTER TABLE bot_reminders DROP COLUMN owner_asks_json; DELETE FROM run_schema_migrations WHERE version = 18;
          ALTER TABLE bot_reminders DROP COLUMN device_json; ALTER TABLE bot_actions DROP COLUMN answered_from_json;
          ALTER TABLE bot_jobs DROP COLUMN device_json; DELETE FROM run_schema_migrations WHERE version = 17;
          DROP TABLE bot_chain_holds; DELETE FROM run_schema_migrations WHERE version = 16;
          DROP TABLE bot_subagent_runs; DELETE FROM run_schema_migrations WHERE version = 15; PRAGMA user_version = 14;`)
        expect(tables(bots)).toEqual(tables(previousBots))
        bots.close()
      }
    })
    previous.close()
    previousBots.close()
    expect(f.runs.store.db.statement('PRAGMA user_version').get()).toEqual({ user_version: RUN_MIGRATIONS.at(-1)!.version })
    expect(f.store.get('PRAGMA user_version')).toEqual({ user_version: BOTS_MIGRATIONS.at(-1)!.version })
    // The older subagent: its run ended at the boot, charged once up to its last heartbeat.
    expect(f.runs.getRun(sent.runId)).toMatchObject({ status: 'interrupted' })
    expect(f.store.dispatch(job.id, 2)).toMatchObject({ kind: 'subagent', usedMs: 2_000, settledBy: 'run' })
    // The work goes on; a subagent it starts now is a delegation.
    const next = f.store.dispatches(job.id).filter((dispatch) => dispatch.kind !== 'subagent').at(-1)!
    expect(f.store.activation(job.id)!.status).toBe('running')
    expect(next.n).toBeGreaterThan(2)
    const again = await start(f, job.id, next.n)
    expect(await again.prepared.authority.subagents!.start({ title: 'Reviews', brief: 'Find reviews.' })).toHaveProperty('started')
    expect(subagentRuns(f, job.id)).toHaveLength(1)
    expect(ledger(job.id)).toHaveLength(1)
    // Settled once: another restart charges the older one nothing more.
    await f.restart({ crashed: true })
    expect(f.store.dispatch(job.id, 2)!.usedMs).toBe(2_000)
  })

  it('a brief over the limit is refused whole and makes no thread; a result over the run database\'s cut is kept whole and read page by page', async () => {
    const job = await work('w1')
    const subagents = job.prepared.authority.subagents!
    const threads = vi.spyOn(f.host.threads, 'ensureExecutionThread')
    expect(await subagents.start({ title: 'Long', brief: 'x'.repeat(32 * 1024 + 1) })).toMatchObject({ refused: expect.stringMatching(/at most 32,768.*Nothing was sent/) })
    expect(threads).not.toHaveBeenCalled()
    expect(subagentRuns(f, job.id)).toEqual([])
    // The tools' schemas name the same limit the work is held to.
    const limitOf = (tool: string, field: string) => (BOT_TOOLS.find((entry) => entry.name === tool)!.parameters as { properties: Record<string, { maxLength?: number }> }).properties[field]!.maxLength
    expect([limitOf('subagent_start', 'brief'), limitOf('subagent_send', 'content')]).toEqual([32 * 1024, 32 * 1024])
    await subagents.start({ title: 'Prices', brief: 'Find the prices.' })
    expect(threads).toHaveBeenCalledTimes(1)
    const child = await startSubagent(f, subagentRuns(f, job.id)[0]!)
    const text = `${'a'.repeat(70_000)}END`
    await finish(f, child.payload, 'completed', { text })
    const read = subagents.result({ subagent: 'Prices' })
    if ('refused' in read) throw new Error(read.refused)
    expect(read.subagents[0]!.result).toBe(text)
    // Through `subagent_result`: a page, where the next starts, and the end reached with `from`.
    expect(subagentData(read).text).toContain('"from": 16000')
    expect(subagentData(read, 64_000).text).toContain('aEND')
  })

  it('a running subagent takes its own work\'s message at its next step, once; before its runtime takes messages it is refused, and another work can\'t reach it', async () => {
    const job = await work('w1')
    const subagents = job.prepared.authority.subagents!
    await subagents.start({ title: 'Prices', brief: 'Find the prices.' })
    const child = await startSubagent(f, subagentRuns(f, job.id)[0]!)
    const steer = child.prepared.steer!
    expect(await subagents.send({ subagent: 'Prices', message: 'Only ones under 300.' })).toMatchObject({ refused: expect.stringMatching(/can't take a message/) })
    steer.attached()
    expect(await subagents.send({ subagent: 'Prices', message: 'Only ones under 300.' })).toMatchObject({ sent: { subagent: 'Prices', state: 'running' } })
    expect(steer.peek()).toContain('Only ones under 300.')
    const taken = steer.take()!
    steer.accepted(taken.token)
    expect(steer.peek()).toBeUndefined()
    // Another work of the same bot knows no such subagent.
    const other = await work('w2')
    expect(await other.prepared.authority.subagents!.send({ subagent: 'Prices', message: 'Stop.' })).toHaveProperty('refused')
    expect(steer.peek()).toBeUndefined()
  })

  it('a grant narrowed while subagents run: the running work and subagent refuse what was taken away at their next call; one not started yet blocks as the work\'s own next turn would', async () => {
    const job = await work('w1')
    const subagents = job.prepared.authority.subagents!
    await subagents.start({ title: 'Running', brief: 'Search.' })
    await subagents.start({ title: 'Queued', brief: 'Search later.' })
    const [running, queued] = subagentRuns(f, job.id)
    const child = await startSubagent(f, running!)
    expect(job.prepared.authority.check(app('web_search'))).toEqual({ ok: true })
    expect(child.prepared.authority.check(app('web_search'))).toEqual({ ok: true })
    f.bots.narrowGrant(botId, (manifest) => ({ ...manifest, appTools: manifest.appTools.filter((tool) => tool !== 'web_search') }))
    await flush()
    expect(job.prepared.authority.check(app('web_search'))).toMatchObject({ ok: false })
    expect(child.prepared.authority.check(app('web_search'))).toMatchObject({ ok: false })
    // What it still holds goes on.
    expect(child.prepared.authority.check(app('web_fetch'))).toEqual({ ok: true })
    // The queued one is prepared under the wider grant's work: refused as a main turn of it is.
    const effect = turnStart(queued!)
    await f.bots.refresh(effect.payload as never)
    expect(f.bots.prepare(effect.payload as never)).toMatchObject({ code: 'bot_grant_revoked' })
  })
})
