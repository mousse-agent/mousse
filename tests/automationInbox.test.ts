import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { ScheduledJobStore } from '../src/mms/scheduled/ScheduledJobStore'
import { ScheduledJobService } from '../src/mms/scheduled/ScheduledJobService'
import { AutomationRuns, RunReportError } from '../src/mms/automations/AutomationRuns'
import { runAnswer } from '../src/mms/automations/runAnswer'
import { AutomationDrafts } from '../src/mms/automations/AutomationDrafts'
import { mergeRemoteInboxes } from '../src/mms/automations/remoteInbox'
import { automationTools, type AutomationToolHost } from '../src/mms/run/mcp/appTools/automations'
import type { AppToolHost } from '../src/mms/run/mcp/appTools/host'
import type { ToolCallContext } from '../src/mms/run/mcp/appTools/types'
import { openForPerson, resolvedRun } from '../src/shared/automationInbox'
import type { ChatMessage, Thread } from '../src/shared/types'

let home: string
let previousHome: string | undefined
let runs: AutomationRuns

beforeEach(() => {
  previousHome = process.env.MOUSSE_HOME
  home = mkdtempSync(join(tmpdir(), 'mousse-inbox-'))
  process.env.MOUSSE_HOME = home
  runs = new AutomationRuns({ profileHome: home })
})
afterEach(() => {
  runs.close()
  if (previousHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

const begin = (jobId: string, key: string, extra: Partial<Parameters<AutomationRuns['begin']>[0]> = {}) =>
  runs.begin({ jobId, jobName: `Job ${jobId}`, occurrenceKey: key, projectId: 'p1', ...extra })

describe('old runs', () => {
  it('go after 180 days at open, keeping each automation\'s newest and any with an open item', () => {
    runs.close()
    const start = Date.parse('2026-01-01T00:00:00Z')
    const old = new AutomationRuns({ profileHome: home, clock: () => start })
    for (const key of ['k1', 'k2', 'k3']) {
      old.begin({ jobId: 'j1', jobName: 'Job j1', occurrenceKey: key })
      old.finish({ jobId: 'j1', occurrenceKey: key, failed: false })
    }
    old.begin({ jobId: 'j2', jobName: 'Job j2', occurrenceKey: 'k1' })
    old.finish({ jobId: 'j2', occurrenceKey: 'k1', failed: true, error: 'broke' })
    old.begin({ jobId: 'j2', jobName: 'Job j2', occurrenceKey: 'k2' })
    old.finish({ jobId: 'j2', occurrenceKey: 'k2', failed: false })
    old.close()
    runs = new AutomationRuns({ profileHome: home, clock: () => start + 200 * 24 * 60 * 60_000 })
    const left = runs.list().runs.map((run) => `${run.jobId}#${run.number}`).sort()
    expect(left).toEqual(['j1#3', 'j2#1', 'j2#2'])
    expect(runs.begin({ jobId: 'j1', jobName: 'Job j1', occurrenceKey: 'k4' }).number).toBe(4)
  })
})

describe('run_report and the run record', () => {
  it('stores one report per run (a second call replaces it), and a run that ends without one shows No report, never quiet', () => {
    const first = begin('j1', '2026-11-09T09:00:00Z')
    runs.update('j1', '2026-11-09T09:00:00Z', { threadId: 't1', engineRunId: 'engine-1' })
    expect(first).toMatchObject({ number: 1, state: 'running', items: [] })
    runs.report({ threadId: 't1', runId: 'engine-1' }, { level: 'fyi', summary: 'Merged 3 patch updates' })
    const replaced = runs.report({ threadId: 't1' }, { level: 'look', summary: 'checkout.spec failed 3 of 20 reruns\nmore detail is ignored' })
    expect(replaced).toMatchObject({ level: 'look', summary: 'checkout.spec failed 3 of 20 reruns' })
    expect(runs.finish({ jobId: 'j1', occurrenceKey: '2026-11-09T09:00:00Z', failed: false })).toMatchObject({ state: 'done', level: 'look' })

    begin('j1', '2026-11-09T10:00:00Z', { threadId: 't2' })
    const none = runs.finish({ jobId: 'j1', occurrenceKey: '2026-11-09T10:00:00Z', failed: false })
    expect(none.number).toBe(2)
    expect(none.level).toBeUndefined()
    expect(none.items).toEqual([])
    // [SILENT] with no report stays internal and reads as quiet.
    begin('j1', '2026-11-09T11:00:00Z')
    expect(runs.finish({ jobId: 'j1', occurrenceKey: '2026-11-09T11:00:00Z', failed: false, silent: true }).level).toBe('quiet')
  })

  it('keeps the steps as they change, each with when it came to its state, and ends the one it was on as the run ended', () => {
    let now = Date.parse('2026-12-29T09:00:00Z')
    runs.close()
    runs = new AutomationRuns({ profileHome: home, clock: () => now })
    const at = (minutes: number) => new Date(Date.parse('2026-12-29T09:00:00Z') + minutes * 60_000).toISOString()
    const steps = (...list: Array<[string, string]>) => { now += 60_000; return runs.report({ threadId: 't1' }, { steps: list.map(([text, state]) => ({ text, state })) }) }
    for (const failed of [false, true]) {
      now = Date.parse('2026-12-29T09:00:00Z')
      begin(`j-${failed}`, 'k1', { threadId: 't1' })
      expect(steps(['Check free space', 'doing'], ['Clear old builds', 'todo'], ['Write it up', 'todo']).level).toBeUndefined()
      steps(['90 GB free on /home', 'done'], ['Clear old builds', 'doing'], ['Write it up', 'todo'])
      steps(['90 GB free on /home', 'done'], ['Clear old builds', 'doing'], ['Write it up', 'todo'])
      now += 60_000
      expect(runs.finish({ jobId: `j-${failed}`, occurrenceKey: 'k1', failed }).steps).toEqual([
        { text: '90 GB free on /home', state: 'done', at: at(2) },
        { text: 'Clear old builds', state: failed ? 'failed' : 'done', at: at(4) },
        { text: 'Write it up', state: 'todo' }
      ])
    }
  })

  it('refuses a report that says nothing, or half a report', () => {
    begin('j1', 'k1', { threadId: 't1' })
    for (const report of [{}, { level: 'fyi' }, { summary: 'Done' }, { level: 'loud', summary: 'Done' }, { steps: [{ text: 'Check', state: 'started' }] }, { steps: [{ text: ' ', state: 'done' }] }])
      expect(() => runs.report({ threadId: 't1' }, report), JSON.stringify(report)).toThrow(RunReportError)
    expect(runs.list().runs[0]).not.toHaveProperty('steps')
  })

  it('keeps a run held by a usage limit as the same run when it starts again', () => {
    begin('j1', 'k1')
    runs.update('j1', 'k1', { state: 'paused_usage', until: '2026-11-09T14:00:00Z' })
    expect(runs.list().runs[0]).toMatchObject({ state: 'paused_usage', until: '2026-11-09T14:00:00Z' })
    const resumed = begin('j1', 'k2')
    expect(resumed).toMatchObject({ number: 1, state: 'running' })
    expect(resumed.until).toBeUndefined()
    expect(runs.list().runs).toHaveLength(1)
  })
})

describe('the Needs you queue', () => {
  it('holds needs_you reports and failed runs until Resolve; opening or listing a run never resolves it; Undo reopens', () => {
    begin('j1', 'k1', { threadId: 't1' })
    runs.report({ threadId: 't1' }, { level: 'needs_you', summary: 'lodash 5 breaks 2 tests: pin or patch?' })
    // A live run joins the queue when it ends.
    expect(openForPerson(runs.list().runs[0]!)).toBe(false)
    const asked = runs.finish({ jobId: 'j1', occurrenceKey: 'k1', failed: false })
    expect(asked.items).toMatchObject([{ kind: 'needs_you', assignee: { kind: 'person' } }])
    const failed = runs.finish({ jobId: 'j2', jobName: 'Release notes', occurrenceKey: 'k1', failed: true, error: 'No access to mousse-plus' })
    expect(failed).toMatchObject({ state: 'failed', error: 'No access to mousse-plus', items: [{ kind: 'failed' }] })

    // Reading the run (opening it) changes nothing.
    runs.get(asked.id)
    runs.list()
    expect(runs.list().runs.filter(openForPerson)).toHaveLength(2)

    expect(runs.resolve(asked.id)).toBe(1)
    expect(runs.resolve(asked.id)).toBe(0)
    expect(resolvedRun(runs.get(asked.id)!)).toBe(true)
    expect(runs.list().undo).toMatchObject({ runId: asked.id, jobName: 'Job j1', at: expect.any(String) })
    runs.resolve(failed.id)
    expect(runs.undo()).toBe(failed.id)
    expect(openForPerson(runs.get(failed.id)!)).toBe(true)
    expect(runs.undo()).toBe(asked.id)
    expect(openForPerson(runs.get(asked.id)!)).toBe(true)
    expect(runs.undo()).toBeUndefined()
  })

  it('opening an ended run closes its failure and those before it, never a question or a run still going', () => {
    const before = runs.finish({ jobId: 'j1', occurrenceKey: 'k1', failed: true, error: 'No access' })
    begin('j1', 'k2', { threadId: 't2' })
    runs.report({ threadId: 't2' }, { level: 'needs_you', summary: 'Pin lodash or patch it?', options: ['Pin lodash 4', 'Patch the calls'] })
    const asked = runs.finish({ jobId: 'j1', occurrenceKey: 'k2', failed: false })
    const other = runs.finish({ jobId: 'j2', occurrenceKey: 'k1', failed: true, error: 'No access' })
    const live = begin('j1', 'k3', { threadId: 't3' })
    expect(asked.options).toEqual(['Pin lodash 4', 'Patch the calls'])

    expect(runs.seen(live.id)).toBe(false)
    expect(runs.seen(asked.id)).toBe(true)
    expect(runs.seen(asked.id)).toBe(false)
    expect([before, asked, other, live].map((run) => Boolean(runs.get(run.id)!.seenAt))).toEqual([true, true, false, false])
    expect([before, asked, other].map((run) => openForPerson(runs.get(run.id)!))).toEqual([false, true, true])
  })

  it('goes on with the run whose question is answered: the same steps move on, and it ends as new, asks again or fails', () => {
    begin('j1', 'k1', { threadId: 't1' })
    runs.update('j1', 'k1', { engineRunId: 'turn-1' })
    runs.report({ threadId: 't1', runId: 'turn-1' }, { level: 'needs_you', summary: 'Delete the build?', options: ['Delete', 'Keep'], steps: [{ text: 'Found a build', state: 'done' }, { text: 'Delete it', state: 'todo' }] })
    const { id } = runs.finish({ jobId: 'j1', occurrenceKey: 'k1', failed: false })
    const now = () => runs.get(id)!
    const open = () => now().items.filter((item) => !item.resolvedAt).map((item) => item.kind)

    runs.answered('t1', 'turn-2')
    expect(now()).toMatchObject({ state: 'running' })
    expect(now().endedAt).toBeUndefined()
    expect(open()).toEqual([])
    // A turn of the thread that is not the answer's reports nothing on it; the answer's does.
    expect(() => runs.report({ threadId: 't1', runId: 'turn-9' }, { level: 'fyi', summary: 'Other work' })).toThrow(RunReportError)
    runs.report({ threadId: 't1', runId: 'turn-2' }, { steps: [{ text: 'Found a build', state: 'done' }, { text: 'Deleting it', state: 'doing' }] })
    expect(runs.openAsk('t1', 'ask-1', 'approval')).toBe(true)
    expect(open()).toEqual(['approval'])
    runs.closeAsk('ask-1')
    runs.addFiles({ threadId: 't1', runId: 'turn-2' }, 1)
    runs.report({ threadId: 't1', runId: 'turn-2' }, { level: 'needs_you', summary: 'Empty the bin too?' })
    expect(open()).toEqual([])
    runs.seen(id)
    runs.turnEnded('turn-2')
    expect(now()).toMatchObject({ state: 'done', summary: 'Empty the bin too?', files: 1, steps: [{ state: 'done' }, { state: 'done' }] })
    expect(now().seenAt).toBeUndefined()
    expect(open()).toEqual(['needs_you'])

    runs.answered('t1', 'turn-3')
    runs.turnEnded('turn-3', 'It was stopped')
    // Stopped before it said anything: the file it had handed over still counts.
    expect(now()).toMatchObject({ state: 'failed', error: 'It was stopped', files: 1 })
    expect(open()).toEqual(['failed'])
    // Its answer is the last reply of these.
    expect(runs.turnsOf(id)).toEqual(['turn-1', 'turn-2', 'turn-3'])

    // Nothing is asked now: a message on the thread starts nothing of the run's.
    runs.answered('t1', 'turn-4')
    expect(now().state).toBe('failed')
  })

  it('answers a question read by the turn of another run, which stays that run\'s', () => {
    begin('j1', 'k1', { threadId: 't1' })
    runs.report({ threadId: 't1' }, { level: 'needs_you', summary: 'Delete the build?' })
    const asked = runs.finish({ jobId: 'j1', occurrenceKey: 'k1', failed: false })
    const next = begin('j1', 'k2', { threadId: 't1' })
    runs.update('j1', 'k2', { engineRunId: 'turn-2' })
    runs.answered('t1', 'turn-2')
    expect(runs.get(asked.id)).toMatchObject({ state: 'done', items: [{ resolvedBy: 'answered' }] })
    expect(runs.liveRunFor({ threadId: 't1', runId: 'turn-2' })?.id).toBe(next.id)
  })

  it('stays listed while it goes on and once it ended again, however many runs came since', () => {
    let now = Date.now()
    runs.close()
    runs = new AutomationRuns({ profileHome: home, clock: () => (now += 1_000) })
    begin('j1', 'k0', { threadId: 't1' })
    runs.report({ threadId: 't1' }, { level: 'needs_you', summary: 'Delete the build?' })
    const { id } = runs.finish({ jobId: 'j1', occurrenceKey: 'k0', failed: false })
    for (let index = 1; index <= 5; index += 1) { begin('j2', `k${index}`, { threadId: `other-${index}` }); runs.finish({ jobId: 'j2', occurrenceKey: `k${index}`, failed: false }) }
    const listed = () => runs.list({ limit: 3 }).runs.find((run) => run.id === id)?.state
    expect(listed()).toBe('done')
    runs.answered('t1', 'turn-2')
    expect(listed()).toBe('running')
    runs.turnEnded('turn-2')
    expect(listed()).toBe('done')
  })

  it('leaves new, for another computer, the earlier runs that one may not see', () => {
    begin('j1', 'k1', { threadId: 'private' })
    const hidden = runs.finish({ jobId: 'j1', occurrenceKey: 'k1', failed: true, error: 'No access' })
    begin('j1', 'k2', { threadId: 'shared' })
    const shown = runs.finish({ jobId: 'j1', occurrenceKey: 'k2', failed: false })
    expect(runs.seen(shown.id, (id) => id === shown.id)).toBe(true)
    expect(runs.get(shown.id)!.seenAt).toBeDefined()
    expect(runs.get(hidden.id)!.seenAt).toBeUndefined()
    expect(runs.get(hidden.id)!.items[0]!.resolvedAt).toBeUndefined()
    // Opened here, it takes those before it along.
    expect(runs.seen(shown.id)).toBe(true)
    expect(runs.get(hidden.id)!.seenAt).toBeDefined()
    expect(runs.get(hidden.id)!.items[0]!.resolvedAt).toBeDefined()
  })

  it('makes an approval or a question on a run\'s thread an item until it is answered where it was asked', () => {
    begin('j1', 'k1', { threadId: 't1' })
    expect(runs.openAsk('not-a-run', 'q0', 'ask')).toBe(false)
    expect(runs.openAsk('t1', 'q1', 'approval')).toBe(true)
    runs.openAsk('t1', 'q2', 'ask')
    expect(runs.list().runs[0]!.items.map((item) => item.kind)).toEqual(['approval', 'ask'])
    expect(runs.closeAsk('q1')).toBe(true)
    const items = runs.list().runs[0]!.items
    expect(items.find((item) => item.kind === 'approval')).toMatchObject({ resolvedBy: 'answered' })
    expect(items.find((item) => item.kind === 'ask')?.resolvedAt).toBeUndefined()
    // Answering is not the person's Resolve: Undo does not reopen it.
    expect(runs.undo()).toBeUndefined()
  })

  it('clears Worth a look and No report runs via Resolve without inflating Needs you counts, and Undo puts them back', () => {
    begin('j1', 'k-look', { threadId: 't-look' })
    runs.report({ threadId: 't-look' }, { level: 'look', summary: 'Check disk space' })
    const look = runs.finish({ jobId: 'j1', occurrenceKey: 'k-look', failed: false })
    begin('j2', 'k-none', { threadId: 't-none' })
    const none = runs.finish({ jobId: 'j2', occurrenceKey: 'k-none', failed: false })

    expect(runs.counts().total).toBe(0)
    expect(openForPerson(look)).toBe(false)
    expect(openForPerson(none)).toBe(false)

    expect(runs.resolve(look.id)).toBe(1)
    expect(runs.resolve(look.id)).toBe(0)
    expect(resolvedRun(runs.get(look.id)!)).toBe(true)
    expect(runs.counts().total).toBe(0)
    expect(runs.list().undo).toMatchObject({ runId: look.id, jobName: 'Job j1' })

    expect(runs.resolve(none.id)).toBe(1)
    expect(resolvedRun(runs.get(none.id)!)).toBe(true)

    expect(runs.undo()).toBe(none.id)
    expect(resolvedRun(runs.get(none.id)!)).toBe(false)
    expect(openForPerson(runs.get(none.id)!)).toBe(false)
    expect(runs.get(none.id)!.items).toEqual([])

    expect(runs.undo()).toBe(look.id)
    expect(resolvedRun(runs.get(look.id)!)).toBe(false)
    expect(runs.get(look.id)!.items).toEqual([])
  })
})

describe('what a run said, read from its thread', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 29, 9, minute)).toISOString()
  const message = (id: string, minute: number, content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({ id, role: 'assistant', content, timestamp: at(minute), ...extra })
  /** The message that opens a turn; the replies after it need not name the turn. */
  const opens = (turnId: string, minute: number, extra: Partial<ChatMessage> = {}) => message(`${turnId}:user`, minute, 'Go.', { role: 'user', turnId, ...extra })
  const file = { id: 'hf_1', name: 'report.md', path: '/work/report.md', size: 9, modifiedAt: at(0), type: 'text' as const }
  // One thread with runs of an automation, and what the person wrote after the first.
  const thread = [
    opens('turn-1', 0),
    message('m1', 1, 'Looking at /home.'),
    message('m2', 1, 'df', { kind: 'tool_call' }),
    message('m3', 2, '90 GB free on /home.', { handedFiles: [file] }),
    message('steer', 3, 'And /tmp?', { role: 'user', steered: true }),
    opens('person', 5),
    message('m5', 6, 'The model download took it.'),
    opens('turn-2', 10),
    message('m6', 11, 'Checking again.'),
    message('m7', 12, '[SILENT]'),
    opens('turn-3', 20),
    message('m8', 21, 'Half of it is', { incomplete: true, handedFiles: [file] }),
    opens('answered', 25),
    opens('chat', 28, { turnId: undefined, workflowInvocationId: 'workflow' }),
    message('m9', 29, 'Shipped.'),
    opens('person-2', 30),
    message('m10', 31, '92 GB free.')
  ]
  /** The thread a page at a time, each naming the one before it by where it starts, as the store does. */
  const pages = (all: ChatMessage[], size: number) => async (before?: string) => {
    const end = before ? Number(before) : all.length
    const start = Math.max(0, end - size)
    return { messages: all.slice(start, end), ...(start ? { earlier: { before: String(start) } } : {}) }
  }
  const first = { messageId: 'm3', text: '90 GB free on /home.', files: [file] }

  it.each<[string, number, number | undefined, string[], object, object]>([
    ['its last reply, with the files it hands over', 0, 4, ['turn-1'], {}, first],
    ['no reply of the turn it waited behind, when its own said nothing', 0, 26, ['answered'], {}, {}],
    ['nothing for one that failed before it had a turn', 0, 9, [], {}, {}],
    ['nothing for one that ended with nothing new', 10, 13, ['turn-2'], {}, {}],
    ['nothing while it still goes', 19, undefined, ['turn-3'], {}, {}],
    ['what a stopped one had written', 19, 22, ['turn-3'], {}, { messageId: 'm8', text: 'Half of it is', files: [file] }],
    ['what it said before an answer whose turn said nothing', 19, 26, ['turn-3', 'answered'], {}, { messageId: 'm8', text: 'Half of it is', files: [file] }],
    ['a workflow\'s own, not what was said in the thread while it ran', 27, 32, ['workflow'], {}, { messageId: 'm9', text: 'Shipped.' }],
    ['for a bot\'s, the last reply while it went', 0, 5, [], { botId: 'bot_1' }, first]
  ])('is %s', async (_what, from, to, turns, extra, answer) => {
    const run = { startedAt: at(from), ...(to === undefined ? {} : { endedAt: at(to) }), ...extra }
    // The same when the thread is read a page at a time.
    for (const size of [50, 2]) expect(await runAnswer(run, turns, pages(thread, size))).toEqual(answer)
  })

  it('is found however much was written in the thread since', async () => {
    const later = Array.from({ length: 5_000 }, () => message('again', 40, 'More.'))
    expect(await runAnswer({ startedAt: at(0), endedAt: at(4) }, ['turn-1'], pages([...thread, ...later], 50))).toEqual(first)
  })
})

describe('Tuning notes', () => {
  it('drops a deleted automation\'s notes and meta, and keeps its runs', () => {
    const run = runs.finish({ jobId: 'j1', occurrenceKey: 'k1', failed: false })
    runs.calibrate(run.id, 'missed')
    runs.setMeta('j1', { originThreadId: 't-chat', context: 'this test' })
    runs.forgetAutomation('j1')
    expect(runs.tuning('j1')).toEqual([])
    expect(runs.meta('j1')).toBeUndefined()
    expect(runs.list().runs).toHaveLength(1)
  })

  it('closes what a deleted automation asked, and keeps what one asked that ran as often as it was made to', () => {
    const ask = (jobId: string) => {
      begin(jobId, 'k1', { threadId: jobId })
      runs.report({ threadId: jobId }, { level: 'needs_you', summary: 'Delete the build?' })
      return runs.finish({ jobId, occurrenceKey: 'k1', failed: false }).id
    }
    const [deleted, spent] = [ask('j1'), ask('j2')]
    runs.forgetAutomation('j1')
    runs.forgetAutomation('j2', { spent: true })
    expect([deleted, spent].map((id) => runs.get(id)!.items.some((item) => !item.resolvedAt))).toEqual([false, true])
  })
})

describe('usage', () => {
  it('never gives a person’s turn on a reused thread to a run that waits there, or to one another engine run is doing', () => {
    begin('j2', 'k2', { threadId: 't2' })
    runs.update('j2', 'k2', { state: 'paused_usage', until: '2026-11-09T14:00:00Z' })
    expect(runs.addUsage({ threadId: 't2', runId: 'person-turn' }, { model: 'claude-x', input: 1, output: 1, cacheRead: 0, cacheWrite: 0 })).toBe(false)
    expect(runs.liveRunFor({ threadId: 't2', runId: 'person-turn' })).toBeUndefined()
    begin('j3', 'k3', { threadId: 't3' })
    runs.update('j3', 'k3', { engineRunId: 'engine-3' })
    expect(runs.liveRunFor({ threadId: 't3', runId: 'person-turn' })).toBeUndefined()
    expect(runs.addUsage({ threadId: 't3', runId: 'person-turn' }, { model: 'claude-x', input: 1, output: 1, cacheRead: 0, cacheWrite: 0 })).toBe(false)
    expect(runs.liveRunFor({ threadId: 't3', runId: 'engine-3' })).toMatchObject({ jobId: 'j3' })
  })
})

describe('the draft tool in an ordinary chat', () => {
  function drafts() {
    const store = new ScheduledJobStore(MousseConfigStore.loadProfile(home))
    const scheduler = new ScheduledJobService({ runIsolated: async () => ({ text: 'Done.', silent: false }) }, store)
    const threads = new Map<string, Thread>([['chat', { id: 'chat', name: 'Fix flaky checkout test', projectId: 'p1' } as Thread]])
    return new AutomationDrafts({
      get: (id) => scheduler.getJob(id),
      list: () => scheduler.listJobs(),
      create: (input) => scheduler.createJob(input),
      update: (id, patch) => scheduler.updateJob(id, patch),
      remove: (id) => scheduler.deleteJob(id),
      pause: (id, reason, until) => scheduler.pauseJob(id, reason, until),
      resume: (id, starter) => scheduler.resumeJob(id, starter),
      projects: () => [{ id: 'p1', name: 'mousse' }],
      thread: (id) => threads.get(id),
      threadMode: () => 'accept_edits',
      jobRefusal: () => undefined,
      reuseThread: (job) => ({ id: `thread-for-${job.id}` }),
      meta: { get: (jobId) => runs.meta(jobId), set: (jobId, meta) => runs.setMeta(jobId, meta), move: (from, to) => runs.moveMeta(from, to) }
    })
  }
  const ctx = (threadId: string) => ({ caller: { threadId, runId: 'r1' }, turn: { threadId }, toolCallId: 'c1' }) as unknown as ToolCallContext
  const CHECK = {
    name: 'Flaky checkout check',
    trigger: { kind: 'time', schedule: { kind: 'cron', expr: '0 9 * * *' } },
    prompt: 'Rerun checkout.spec 20 times on main; report only failures.',
    project: 'mousse',
    context: 'Rerun checkout.spec 20× on main; report only failures, with the failing seed and log.'
  }

  it('is offered to a person\'s chat, keeps what "this" meant and where it was made, and no other chat saves over its draft', async () => {
    const service = drafts()
    const host: AutomationToolHost = {
      drafts: service,
      isManagerThread: (id) => id === 'manager',
      botOf: () => undefined,
      ordinaryThread: (id) => id === 'chat' || id === 'other-chat'
    }
    const list = automationTools({ automations: () => host } as unknown as AppToolHost)
    const save = list.find((tool) => tool.name === 'automation_draft_save')!
    expect(save.listed!({ threadId: 'chat', readOnly: false } as never)).toBe(true)
    expect(save.listed!({ threadId: 'run-thread', readOnly: false } as never)).toBe(false)
    // Since #2385 the chat's agent lists automations too; an automation's run thread still does not.
    const automationList = list.find((tool) => tool.name === 'automation_list')!
    expect(automationList.listed!({ threadId: 'chat', readOnly: false } as never)).toBe(true)
    expect(automationList.listed!({ threadId: 'run-thread', readOnly: false } as never)).toBe(false)

    const result = JSON.parse((await save.handler(CHECK, ctx('chat'))).text) as { draftId: string; problems: string[] }
    expect(result.problems).toEqual([])
    const contract = service.list().find((entry) => entry.id === result.draftId)!
    expect(contract).toMatchObject({ draft: true, context: CHECK.context, createdFrom: { threadId: 'chat' } })
    expect(runs.meta(result.draftId)).toEqual({ originThreadId: 'chat', context: CHECK.context })
    // Another chat cannot save over it.
    expect((await save.handler({ ...CHECK, draftId: result.draftId }, ctx('other-chat'))).isError).toBe(true)
    // Turn on keeps where it came from; its runs never post into that chat (a new thread each run).
    const job = service.turnOn(result.draftId, 'local')
    expect(job).toMatchObject({ enabled: true, createThread: true })
    expect(job.threadId).toBeUndefined()
    expect(service.contract(job)).toMatchObject({ createdFrom: { threadId: 'chat' }, context: CHECK.context })
  })
})

describe('the window’s inbox of several computers', () => {
  it('offers the newest Resolve of any computer by when it was made, even when its run is older than the runs listed', () => {
    const job = 'j-old'
    const old = runs.finish({ jobId: job, jobName: 'Old', occurrenceKey: 'k-old', failed: true })
    runs.resolve(old.id)
    const local = runs.list()
    // This computer's list no longer carries the run (older than the newest it lists).
    const capped = { ...local, runs: local.runs.filter((run) => run.id !== old.id) }
    const earlier = new Date(Date.parse(local.undo!.at!) - 60_000).toISOString()
    const remoteRun = { id: 'nod_x:run_r', jobId: 'nod_x:j', jobName: 'There', number: 1, startedAt: earlier, state: 'done' as const, usage: [], items: [{ id: 'i', runId: 'nod_x:run_r', kind: 'failed' as const, assignee: { kind: 'person' as const }, createdAt: earlier, resolvedAt: earlier, resolvedBy: 'person' as const }] }
    const remote = { ...local, runs: [remoteRun], tuning: [], meta: [], undo: { runId: remoteRun.id, jobName: 'There', at: earlier } }
    expect(mergeRemoteInboxes(capped, [{ inbox: remote }]).undo?.runId).toBe(old.id)
    // A Resolve made there later is offered instead.
    const later = new Date(Date.parse(local.undo!.at!) + 60_000).toISOString()
    expect(mergeRemoteInboxes(capped, [{ inbox: { ...remote, undo: { ...remote.undo, at: later } } }]).undo?.runId).toBe(remoteRun.id)
    // Undo of a Resolve that is no longer the newest undoes nothing.
    const newer = runs.finish({ jobId: job, jobName: 'Old', occurrenceKey: 'k-new', failed: true })
    runs.resolve(newer.id)
    expect(runs.undo({ runId: old.id })).toBeUndefined()
    expect(openForPerson(runs.get(newer.id)!)).toBe(false)
    expect(runs.undo({ runId: newer.id })).toBe(newer.id)
  })
})
