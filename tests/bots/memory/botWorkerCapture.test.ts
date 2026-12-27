/**
 * Works that use one thread after another (docs/plans/bot-persistent-workers.md §2): each row is journaled for the work that
 * wrote it, and a thread is only said to be fully copied when that can be shown. Over the real `bots.db`, `thread.db`, journal
 * and the profile's own wiring. Rows are as the app writes them: a turn's prompt is marked with its run (`turnId`), its calls
 * name their run while it goes on (`activity.runId`), its words are bare, and its end marks every row of it.
 *
 * Inputs:
 * - who asks for the copy: the work that wrote the rows, its successor (first or while it runs), the startup catch-up
 * - where the cursor is: at the end, lost, behind, on a row no longer there
 * - a row: marked, bare inside a turn, bare after a restart, of the owner's own turn, of an earlier turn after a later one,
 *   still running or streaming, changed after it was copied, conflicting marks or a bare row after a newer turn
 * - the thread: written since, unreadable, empty, with no stamp
 * - the dispatch: running, ended, never started, followed by another, its rows missing
 * - what went: one entry (Forget), the history (wipe), everything (reset, import); a restart alone
 * - a call held for the owner, in the first work or in the second
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { actionDigest } from '../../../src/mms/bots/actions/BotActions'
import { botThreadsForCatchUp, SUBAGENT_JOURNAL_PREFIX } from '../../../src/mms/bots/memory/capture'
import { createProfileBotMemory } from '../../../src/mms/bots/memory/profileMemory'
import { BotStore } from '../../../src/mms/bots/store/BotStore'
import { ProjectManager } from '../../../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../../../src/mms/data/ThreadDataStore'
import type { ChatMessage } from '../../../src/shared/types'

const BOT = 'ada'
let home: string
let store: BotStore
let threads: ThreadDataStore
let memory: ReturnType<typeof createProfileBotMemory>
let threadId: string
let unreadable: boolean
let clock: number
let ids: number

function open(): void {
  store = new BotStore({ profileHome: home, clock: () => clock })
  threads = new ThreadDataStore(new ProjectManager(home), home, { profileId: 'p1' })
  memory = createProfileBotMemory({
    memory: { db: store.db, clock: () => clock, log: () => {} },
    activations: store,
    journal: {
      asksFirstEnabled: () => true,
      readThread: (id) => { if (unreadable) throw new Error('EIO'); return threads.loadThreadData(id) },
      transcriptStamp: (id) => threads.transcriptStamp(id),
      listThreads: () => botThreadsForCatchUp(store.captureThreads()),
      isSubagentThread: (id) => store.threadRole(id) === 'subagent'
    }
  })
}
const restart = () => { store.close(); open() }

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bot-worker-capture-'))
  clock = Date.parse('2026-12-01T10:00:00.000Z')
  ids = 0
  unreadable = false
  open()
  store.run('INSERT INTO bot_registry(bot_id, created_at) VALUES(?, ?)', BOT, store.now())
  threadId = threads.ensureExecutionThread('bot-work', 'Work').id
  store.run("INSERT INTO bot_threads(thread_id, bot_id, role, key, activation_id) VALUES(?, ?, 'activation', 'work', 'A')", threadId, BOT)
})
afterEach(() => {
  store.close()
  rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

const edit = (change: (rows: ChatMessage[]) => ChatMessage[]) => { threads.mutateThreadData(threadId, (now) => ({ messages: change([...now.messages]) })) }
const add = (row: Partial<ChatMessage>) => {
  const id = `m${++ids}`
  clock += 1000
  edit((rows) => [...rows, { id, role: 'assistant', content: '', timestamp: new Date(clock).toISOString(), ...row } as ChatMessage])
  return id
}

interface Turn { work: string; n: number; runId: string; from: number }
/** The turn starts as the engine and the app start one: its dispatch, its binding and its marked prompt. */
function begin(work: string, n = 1): Turn {
  if (!store.activation(work)) {
    store.insertActivation({ id: work, botId: BOT, revision: 'r', grantDigest: 'g', trigger: { kind: 'manual', input: `Do ${work}` } as never, idempotencyKey: `work:${work}`, status: 'running', createdAt: store.now(), lane: 'run' }, {} as never)
    store.run('UPDATE bot_threads SET activation_id = ? WHERE thread_id = ?', work, threadId)
  }
  const runId = `run-${work}-${n}`
  store.insertDispatch({ activationId: work, n, kind: n === 1 ? 'start' : 'continue', clientRequestId: `${work}:d${n}`, threadId, prompt: { text: `Do ${work}` } as never, policyDigest: 'g' })
  store.run('UPDATE bot_dispatches SET run_id = ?, started_at = ? WHERE activation_id = ? AND n = ?', runId, clock, work, n)
  store.db.transaction(() => store.bindWorkerSession(BOT, store.dispatch(work, n)!.session!, { threadId, activationId: work, n, at: clock }))
  const from = threads.loadThreadData(threadId).messages.length
  add({ role: 'user', content: `${work}${n} asked`, turnId: runId })
  return { work, n, runId, from }
}
const says = (content: string, row: Partial<ChatMessage> = {}) => add({ content, ...row })
/** A call, as the app writes its row (role `system`, which capture leaves out today), or in the shape capture does copy. */
const calls = (turn: Turn, input: Record<string, unknown>, status: 'processing' | 'complete' = 'complete', role: 'system' | 'assistant' = 'system') => add({
  role, kind: 'mcp_tool_call', activity: { kind: 'generic', id: `c${ids}`, toolName: 'Mail__send', status: 'completed', input, runId: turn.runId } as never,
  toolCall: { title: 'Mail__send', summary: '', details: [], toolName: 'Mail__send', input, status, ...(status === 'complete' ? { response: `${turn.work}${turn.n} result` } : {}) }
})
/** The turn's end marks its rows, then its dispatch ends. Its copy is asked for apart (`copy`). */
function finish(turn: Turn, marked = true): void {
  if (marked) edit((rows) => rows.map((row, index) => index >= turn.from ? { ...row, turnId: turn.runId, actionId: `act-${turn.runId}` } : row))
  store.run("UPDATE bot_dispatches SET ended_at = ?, outcome = 'completed' WHERE activation_id = ? AND n = ?", store.now(), turn.work, turn.n)
}
const copy = (work: string) => memory.journal.syncNow({ botId: BOT, threadId, lane: 'run', activationId: work })
const captured = (work: string) => store.db.transaction(() => memory.journal.workerCaptured!({ botId: BOT, threadId, activationId: work }))
const kept = () => memory.memory.journal(BOT).map((row) => [row.activationId, row.text])
const cursor = (change: string) => store.run(`UPDATE bot_memory_state SET value = ${change} WHERE bot_id = ? AND key = ?`, BOT, `cursor:${threadId}`)
const loseCursor = () => store.run('DELETE FROM bot_memory_state WHERE bot_id = ? AND key = ?', BOT, `cursor:${threadId}`)
const holdCall = (work: string, input: Record<string, unknown>) => store.run(`INSERT INTO bot_actions(id, call_key, bot_id, activation_id, lane, kind, target_json, args_json, args_digest, binding_json, status, created_at)
  VALUES(?, ?, ?, ?, 'run', 'mcp', '{}', '{}', ?, '{}', 'done', ?)`, `h-${work}`, `h-${work}`, BOT, work, actionDigest(input), store.now())

/** One whole turn, not copied. */
function whole(work: string, n = 1): Turn {
  const turn = begin(work, n)
  calls(turn, { to: `${work}${n}` })
  says(`${work}${n} found it`)
  finish(turn)
  return turn
}
const rowsOf = (work: string, n = 1) => [[work, `${work}${n} asked`], [work, `${work}${n} found it`]]

describe('each row belongs to the work that wrote it', () => {
  it.each([
    { name: 'the successor\'s copy comes first', run: () => { whole('A'); whole('B'); copy('B') } },
    { name: 'the first work\'s copy comes after the successor ended', run: () => { whole('A'); whole('B'); copy('A') } },
    { name: 'the cursor is lost', run: () => { whole('A'); copy('A'); whole('B'); copy('B'); store.run('DELETE FROM bot_journal'); loseCursor(); copy('B') } },
    { name: 'the cursor is behind', run: () => { whole('A'); whole('B'); copy('B'); store.run('DELETE FROM bot_journal'); cursor('\'{"n":0,"lastId":null}\''); copy('B') } },
    { name: 'Mousse restarted before either was copied', run: async () => { whole('A'); whole('B'); restart(); await memory.journal.catchUp() } }
  ])('$name', async ({ run }) => {
    await run()
    expect(kept()).toEqual([...rowsOf('A'), ...rowsOf('B')])
  })

  it('a late copy for the first work, while the second runs, takes its own rows and leaves the running turn to its end', () => {
    whole('A')
    const b = begin('B')
    calls(b, { to: 'B1' })
    says('B1 found', { streaming: true })
    copy('A')
    expect(kept()).toEqual(rowsOf('A'))
    edit((rows) => rows.map((row) => row.streaming ? { ...row, content: 'B1 found it', streaming: false } : row))
    finish(b)
    copy('B')
    expect(kept()).toEqual([...rowsOf('A'), ...rowsOf('B')])
  })

  it('the second work\'s rows skipped so are copied by the next start when Mousse stopped before its end', async () => {
    whole('A')
    const b = begin('B')
    calls(b, { to: 'B1' })
    copy('A')
    restart()
    await memory.journal.catchUp()
    expect(kept()).toEqual([...rowsOf('A'), ...rowsOf('B').slice(0, 1)])
  })

  it('several turns of one work, and rows a crash left unmarked in it, stay that work\'s', () => {
    const first = begin('A')
    says('A1 cut off')
    finish(first, false)
    whole('A', 2)
    copy('A')
    expect(kept()).toEqual([['A', 'A1 asked'], ['A', 'A1 cut off'], ...rowsOf('A', 2)])
  })

  it('a row nobody can place once two works used the thread is of neither', () => {
    const a = whole('A')
    whole('B')
    says('from the first turn, late', { turnId: a.runId })
    says('bare after it')
    says('the owner wrote here', { role: 'user', turnId: 'run-of-the-owner' })
    copy('B')
    expect(kept().slice(4)).toEqual([['A', 'from the first turn, late'], [null, 'bare after it'], [null, 'the owner wrote here']])
  })

  it('a late row with no run or conflicting marks is never credited to the last worker', () => {
    const a = whole('A')
    const b = whole('B')
    says('late without a mark')
    says('conflicting marks', { turnId: b.runId, activity: { runId: a.runId } as never })
    copy('B')
    expect(kept().slice(4)).toEqual([[null, 'late without a mark'], [null, 'conflicting marks']])
    expect(captured('B')).toBeUndefined()
  })

  it('a new run cannot vouch for an earlier unmarked or conflicting reply after Forget', () => {
    const a = whole('A')
    store.db.transaction(() => store.endSessions(BOT))
    const b = whole('B')
    says('old words without a mark')
    says('old words with conflicting marks', { turnId: b.runId, activity: { runId: a.runId } as never })
    copy('B')
    expect(kept()).toEqual(rowsOf('B'))
  })

  it.each([
    { holder: 'A', masked: [true, false] },
    { holder: 'B', masked: [false, true] }
  ])('a call held in work $holder masks that work\'s arguments only, whoever asks for the copy', ({ holder, masked }) => {
    const secret = { to: 'x', password: 'open sesame' }
    for (const work of ['A', 'B']) { const turn = begin(work); calls(turn, secret, 'complete', 'assistant'); finish(turn) }
    holdCall(holder, secret)
    copy('B')
    expect(memory.memory.journal(BOT).filter((row) => row.kind === 'tool_call').map((row) => [row.activationId, !row.text.includes('open sesame')])).toEqual([['A', masked[0]], ['B', masked[1]]])
  })

  it('a Forget between the two works keeps out what the first said, not what the second does', () => {
    whole('A')
    memory.memory.save(BOT, { lane: 'chat', kind: 'note', text: 'The heron nests behind the pump house.' })
    memory.memory.forget(BOT, { id: 'm1', by: 'owner_ui' })
    whole('B')
    copy('B')
    expect(kept().filter(([work]) => work !== null)).toEqual(rowsOf('B'))
  })

  it('a row nobody can place is not copied once anything was forgotten: it may be of the work from before', () => {
    const a = whole('A')
    whole('B')
    says('from the first turn, late', { turnId: a.runId })
    says('bare after it')
    store.db.transaction(() => store.endSessions(BOT))
    copy('B')
    expect(kept()).toEqual([])
  })

  it('a context thread many works ask, and a subagent\'s, are copied as before', () => {
    store.run("UPDATE bot_threads SET role = 'context', key = 'docs:1'")
    whole('A')
    copy('A')
    whole('B')
    copy('B')
    expect(kept()).toEqual([...rowsOf('A'), ...rowsOf('B')])
    expect(captured('B')).toBeUndefined()
    store.run("UPDATE bot_threads SET key = '@subagent:x'")
    if (store.threadRole(threadId) !== 'subagent') throw new Error('not a subagent thread')
    const n = kept().length
    says('helper words')
    copy('B')
    expect(kept().slice(n)).toEqual([['B', `${SUBAGENT_JOURNAL_PREFIX}helper words`]])
  })
})

describe('whether a work\'s thread is fully copied', () => {
  const proof = (work: string, n = 1) => ({ threadId, activationId: work, n, runId: `run-${work}-${n}` })

  it('proves the last work again on the first catch-up after closing thread storage', async () => {
    whole('A'); copy('A')
    whole('B'); copy('B')
    expect(captured('B')).toEqual(proof('B'))
    threads.closeThreadStorage()
    restart()
    await memory.journal.catchUp()
    expect(captured('B')).toEqual(proof('B'))
    expect(captured('A')).toBeUndefined()
  })

  it('says so for the work that last ran there, for its last dispatch, and for no other', () => {
    whole('A'); copy('A')
    expect(captured('A')).toEqual(proof('A'))
    expect(captured('B')).toBeUndefined()
    whole('A', 2); copy('A')
    expect(captured('A')).toEqual(proof('A', 2))
    whole('B'); copy('B')
    expect(captured('B')).toEqual(proof('B'))
    expect(captured('A')).toBeUndefined()
  })

  it('holds after a restart, and with a call its work held', async () => {
    const secret = { to: 'x', password: 'open sesame' }
    const a = begin('A')
    calls(a, secret, 'complete', 'assistant')
    finish(a)
    copy('A')
    // Held in a later turn of the work: the first turn's arguments were already copied as they were.
    holdCall('A', secret)
    const next = begin('A', 2)
    calls(next, secret, 'complete', 'assistant')
    finish(next)
    copy('A')
    expect(memory.memory.journal(BOT).filter((row) => row.text.includes('open sesame'))).toHaveLength(1)
    restart()
    await memory.journal.catchUp()
    expect(captured('A')).toEqual(proof('A', 2))
  })

  // Each happens to a thread that was fully copied. `again`: whether a new copy may say so again.
  it.each<{ name: string; act: () => void; again: boolean }>([
    { name: 'its cursor is lost', act: loseCursor, again: true },
    { name: 'its cursor went back', act: () => cursor("json_remove(json_set(value, '$.n', 1), '$.worker')"), again: true },
    { name: 'a finished row is written again', act: () => edit((rows) => rows.map((row) => ({ ...row, status: 'x' }) as never)), again: true },
    { name: 'a late bare row', act: () => { says('late') }, again: false },
    { name: 'a late bare row nobody journals', act: () => { add({ role: 'system', content: 'note' }) }, again: true },
    { name: 'a call still running', act: () => { calls({ work: 'A', n: 1, runId: 'run-A-1', from: 0 }, {}, 'processing') }, again: false },
    { name: 'a marked call still running', act: () => { const turn = { work: 'A', n: 1, runId: 'run-A-1', from: ids }; calls(turn, {}, 'processing'); finish(turn) }, again: false },
    { name: 'a marked row still streaming', act: () => { says('wor', { turnId: 'run-A-1', streaming: true }) }, again: false },
    { name: 'the owner\'s own turn there', act: () => { says('hi', { role: 'user', turnId: 'run-of-the-owner' }) }, again: false },
    { name: 'a copied row whose words changed', act: () => edit((rows) => rows.map((row) => row.content === 'A1 found it' ? { ...row, content: 'Something else' } : row)), again: false },
    { name: 'a copied row whose mark is gone', act: () => edit((rows) => rows.map((row) => row.content === 'A1 found it' ? { ...row, turnId: undefined } : row)), again: false },
    { name: 'a call whose mark is gone', act: () => edit((rows) => rows.map((row) => row.toolCall ? { ...row, turnId: undefined, activity: undefined } : row)), again: false },
    { name: 'the turn\'s rows are gone', act: () => edit(() => []), again: false },
    { name: 'the journal lost a row', act: () => store.run("DELETE FROM bot_journal WHERE text = 'A1 found it'"), again: false },
    { name: 'the thread can\'t be read', act: () => { unreadable = true }, again: false },
    { name: 'a next dispatch written and not started', act: () => store.insertDispatch({ activationId: 'A', n: 2, kind: 'continue', clientRequestId: 'A:d2', threadId, prompt: { text: 'more' } as never, policyDigest: 'g' }), again: false },
    { name: 'a next dispatch running', act: () => { begin('A', 2) }, again: false },
    { name: 'a next dispatch that ended and left no row', act: () => { const turn = begin('A', 2); finish(turn); edit((rows) => rows.slice(0, turn.from)) }, again: false },
    { name: 'a next turn cut by a crash', act: () => { const turn = begin('A', 2); says('cut off'); finish(turn, false) }, again: false },
    { name: 'one entry forgotten', act: () => { memory.memory.save(BOT, { lane: 'chat', kind: 'note', text: 'The heron nests.' }); memory.memory.forget(BOT, { id: 'm1', by: 'owner_ui' }) }, again: false },
    { name: 'the history wiped', act: () => { memory.memory.wipe(BOT, true) }, again: false },
    { name: 'a reset or an import', act: () => store.db.transaction(() => store.endSessions(BOT)), again: false }
  ])('not after $name', ({ act, again }) => {
    whole('A'); copy('A')
    expect(captured('A')).toEqual(proof('A'))
    act()
    // A row that is gone from the journal alone is not seen until the thread is looked at again.
    copy('A')
    expect(captured('A')).toEqual(again ? proof('A') : undefined)
  })

  it.each<{ name: string; act: () => void }>([
    { name: 'written', act: () => { says('late') } },
    { name: 'written under its own mark', act: () => { says('late', { turnId: 'run-A-1' }) } },
    { name: 'given a dispatch', act: () => { begin('B') } },
    { name: 'ended by a Forget', act: () => store.db.transaction(() => store.endSessions(BOT)) },
    { name: 'without its cursor', act: loseCursor }
  ])('the claim itself sees that the thread was $name since the copy', ({ act }) => {
    whole('A'); copy('A')
    act()
    expect(captured('A')).toBeUndefined()
  })

  it('never for rows of an earlier work after a later one\'s, or copied under another work\'s name', () => {
    const a = whole('A')
    whole('B'); copy('B')
    expect(captured('B')).toEqual(proof('B'))
    store.run("UPDATE bot_journal SET activation_id = 'B'")
    copy('B')
    expect(captured('B')).toBeUndefined()
    store.run('DELETE FROM bot_journal'); loseCursor(); copy('B')
    expect(captured('B')).toEqual(proof('B'))
    says('late', { turnId: a.runId })
    copy('B')
    expect(captured('B')).toBeUndefined()
  })

  it('works again for the next work after a Forget, whose earlier rows were never copied', () => {
    whole('A')
    store.db.transaction(() => store.endSessions(BOT))
    copy('A')
    expect(captured('A')).toBeUndefined()
    whole('B'); copy('B')
    expect(captured('B')).toEqual(proof('B'))
    expect(kept()).toEqual(rowsOf('B'))
  })
})
