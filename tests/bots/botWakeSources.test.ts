/**
 * What a bot's wakes read from the rest of Mousse: a thread as it stands (gone, out of sight, archived, working, idle),
 * a pull request through the owner's project of that repository, and how a bot names a pull request. A wake on a thread
 * is decided here for bots and threads alike: on its turn's end, or on its archive.
 */
import { describe, expect, it } from 'vitest'
import { pullRequestStateOf, pullRequestWakeEvent, pullRequestWakeHappened, threadWakeEvent, threadWakeOutcome, wakeThreadState, type WakePullRequestState, type WakeThreadDeps, type WakeThreadState } from '../../src/mms/bots/wakeSources'
import { pendingWakeKey, pullRequestOf, wakeEventLabel, wakeFiredLabel, wakeInput, type BotWakeEvent, type BotWakeFired } from '../../src/shared/bots/personal/wakes'

type ThreadWakeEvent = Extract<BotWakeEvent, { kind: 'thread' }>

describe('a thread as a wake sees it', () => {
  const deps = (over: Partial<WakeThreadDeps> = {}): WakeThreadDeps => ({
    thread: () => ({ name: 'Fix login' }),
    trashed: () => false,
    reachable: () => true,
    working: () => false,
    lastRun: () => ({ status: 'completed', endedAt: '2026-11-15T10:00:00.000Z' }),
    ...over
  })
  it.each([
    ['gone', { thread: () => undefined }, { state: 'deleted' }],
    ['in the trash, even out of sight', { trashed: () => true, reachable: () => false }, { state: 'deleted' }],
    ['out of the bot\'s sight (a bot\'s, private or subagent thread)', { reachable: () => false }, { state: 'unreachable' }],
    ['archived, even while a run is ending', { thread: () => ({ name: 'Fix login', archivedAt: '2026-11-15T10:00:00.000Z' }), working: () => true }, { state: 'archived', title: 'Fix login' }],
    ['working', { working: () => true }, { state: 'running', title: 'Fix login' }],
    ['idle after its last run', {}, { state: 'idle', title: 'Fix login', lastRun: { status: 'completed', endedAt: '2026-11-15T10:00:00.000Z' } }],
    ['idle with no run yet', { lastRun: () => undefined }, { state: 'idle', title: 'Fix login' }]
  ])('%s', (_name, over, expected) => {
    expect(wakeThreadState(deps(over as Partial<WakeThreadDeps>), 'home', 't1')).toEqual(expected)
  })

  /** A wake waits for the run that worked when it was set; the thread's other runs don't end it. */
  const runs: Record<string, { status: string; endedAt?: string; ended: boolean }> = {
    r1: { status: 'failed', endedAt: '2026-11-15T10:00:00.000Z', ended: true },
    r2: { status: 'running', ended: false }
  }
  it.each([
    ['working, as the run it works on now', undefined, { working: () => true }, { state: 'running', title: 'Fix login', runId: 'r2' }],
    ['its run ended, though the next one works now: that run\'s outcome', 'r1', { working: () => true }, { state: 'idle', title: 'Fix login', lastRun: { status: 'failed', endedAt: '2026-11-15T10:00:00.000Z' } }],
    ['its run works, though another run of the thread just ended', 'r2', { lastRun: () => ({ status: 'cancelled' }) }, { state: 'running', title: 'Fix login', runId: 'r2' }],
    ['its run unknown: as the thread stands', 'gone', { working: () => true }, { state: 'running', title: 'Fix login', runId: 'r2' }]
  ])('a wake on one run: %s', (_name, runId, over, expected) => {
    const seen = wakeThreadState(deps({ currentRun: () => 'r2', run: (_thread, id) => runs[id], ...(over as Partial<WakeThreadDeps>) }), 'home', 't1', runId)
    expect(seen).toEqual(expected)
  })
})

describe('a pull request through the owner\'s projects', () => {
  const projects = { '/work/app': 'Acme/App', '/work/site': 'acme/site', '/tmp/plain': null as string | null }
  const read = (pull: (folder: string, number: number) => Promise<WakePullRequestState>) => ({
    folders: () => Object.keys(projects),
    repository: async (folder: string) => {
      const name = projects[folder as keyof typeof projects]
      if (!name) throw new Error('not a GitHub repository')
      return name
    },
    pullRequest: pull
  })
  it('reads it through the project of that repository, whatever the case of its name', async () => {
    const seen: string[] = []
    const state = await pullRequestStateOf(read(async (folder, number) => { seen.push(`${folder}#${number}`); return { state: 'merged', title: 'Fix login', mergedAt: '2026-11-20T10:05:00Z', closedAt: '2026-11-20T10:05:00Z' } }), 'acme/app', 12)
    expect(state).toEqual({ state: 'merged', title: 'Fix login', mergedAt: '2026-11-20T10:05:00Z', closedAt: '2026-11-20T10:05:00Z' })
    expect(seen).toEqual(['/work/app#12'])
  })
  it('says none when no project is that repository, and the host\'s words when the read fails', async () => {
    expect(await pullRequestStateOf(read(async () => ({ state: 'open' })), 'other/app', 1)).toEqual({ none: true })
    expect(await pullRequestStateOf(read(async () => { throw new Error('gh: not signed in') }), 'acme/site', 3)).toEqual({ problem: 'gh: not signed in' })
  })
})

describe('when what a pull request wake waits for happened, by the host clock', () => {
  const at = (iso: string) => Date.parse(iso)
  const checks = (...completedAt: Array<string | undefined>) => completedAt.map((time, index) => ({ name: `c${index}`, state: 'passing' as const, ...(time ? { completedAt: time } : {}) }))
  it.each<[string, 'merged' | 'checks' | 'review' | undefined, WakePullRequestState, number | undefined]>([
    ['merged: its merge', undefined, { state: 'merged', mergedAt: '2026-11-20T10:05:00Z' }, at('2026-11-20T10:05:00Z')],
    ['merged while it waited on checks: its merge', 'checks', { state: 'merged', mergedAt: '2026-11-20T10:05:00Z' }, at('2026-11-20T10:05:00Z')],
    ['closed: its close', undefined, { state: 'closed', closedAt: '2026-11-20T10:06:00Z' }, at('2026-11-20T10:06:00Z')],
    ['checks: the last to finish', 'checks', { state: 'open', headSha: 'abc1234', checkRuns: checks('2026-11-20T10:01:00Z', '2026-11-20T10:04:00Z') }, at('2026-11-20T10:04:00Z')],
    ['checks with one of no time: none', 'checks', { state: 'open', headSha: 'abc1234', checkRuns: checks('2026-11-20T10:01:00Z', undefined) }, undefined],
    ['review: when it was submitted', 'review', { state: 'open', reviews: [{ id: 'r1', state: 'approved', author: 'kim', submittedAt: '2026-11-20T10:03:00Z' }] }, at('2026-11-20T10:03:00Z')],
    ['merged by an older host with no time: none', undefined, { state: 'merged' }, undefined]
  ])('%s', (_name, on, read, expected) => {
    const happened = pullRequestWakeHappened({ kind: 'pr', repo: 'acme/app', number: 12, ...(on ? { on } : {}), ...(on === 'review' ? { reviewAfter: { at: null, ids: [] } } : {}) }, read, '2026-11-20T10:00:00Z')
    expect(happened).toBeDefined()
    expect(happened!.at).toBe(expected)
  })

  /** One read shows what the wake waits for and the merge or close: the one that came first, by its own time, wins. */
  const review = (submittedAt?: string) => ({ id: 'r1', state: 'approved' as const, author: 'kim', ...(submittedAt ? { submittedAt } : {}) })
  it.each<[string, 'checks' | 'review', WakePullRequestState, string]>([
    ['a review, then the merge: the review', 'review', { state: 'merged', mergedAt: '2026-11-20T10:07:00Z', reviews: [review('2026-11-20T10:05:00Z')] }, 'review'],
    ['the merge, then a review: the merge', 'review', { state: 'merged', mergedAt: '2026-11-20T10:05:00Z', reviews: [review('2026-11-20T10:07:00Z')] }, 'pr_merged'],
    ['a review, then the close: the review', 'review', { state: 'closed', closedAt: '2026-11-20T10:07:00Z', reviews: [review('2026-11-20T10:05:00Z')] }, 'review'],
    ['a review, and a merge with no time: the review', 'review', { state: 'merged', reviews: [review('2026-11-20T10:05:00Z')] }, 'review'],
    ['checks finished, then the merge: the checks', 'checks', { state: 'merged', mergedAt: '2026-11-20T10:07:00Z', headSha: 'abc1234', checkRuns: checks('2026-11-20T10:05:00Z') }, 'checks'],
    ['checks with no time, and the merge: the merge', 'checks', { state: 'merged', mergedAt: '2026-11-20T10:07:00Z', headSha: 'abc1234', checkRuns: checks(undefined) }, 'pr_merged']
  ])('%s', (_name, on, read, expected) => {
    const happened = pullRequestWakeHappened({ kind: 'pr', repo: 'acme/app', number: 12, on, ...(on === 'review' ? { reviewAfter: { at: null, ids: [] } } : {}) }, read, '2026-11-20T10:00:00Z')
    const fired = happened!.fired
    expect(fired.kind === 'ended' ? fired.reason : fired.kind === 'pr' ? fired.state : fired.kind).toBe(expected)
  })
})

describe('how a bot names a pull request', () => {
  it.each([
    ['acme/app#12', { repo: 'acme/app', number: 12 }],
    ['https://github.com/acme/app/pull/12', { repo: 'acme/app', number: 12 }],
    ['https://github.com/acme/app/pull/12/files', { repo: 'acme/app', number: 12 }],
    [{ repo: 'acme/app', number: 12 }, { repo: 'acme/app', number: 12 }],
    ['#12', undefined],
    ['acme/app', undefined],
    ['https://gitlab.com/acme/app/-/merge_requests/12', undefined],
    [{ repo: 'acme/app', number: 0 }, undefined]
  ])('%j', (given, expected) => {
    expect(pullRequestOf(given)).toEqual(expected)
  })
})


it('preserves current-head checks, submitted reviews, comments, and viewer through the project reader', async () => {
  const detail = {
    state: 'open' as const,
    headSha: 'new-head',
    checkRuns: [{ name: 'test', state: 'pending' as const, url: null }],
    reviews: [{ id: 'review', state: 'approved' as const, author: 'reviewer', submittedAt: '2026-11-16T10:00:00Z', editedAt: '2026-11-16T10:05:00Z' }],
    comments: [{ id: 'c1', author: 'coderabbitai', body: 'All clear', createdAt: '2026-11-16T09:50:00Z', editedAt: '2026-11-16T10:06:00Z', path: null }],
    viewer: 'me'
  }
  expect(await pullRequestStateOf({ folders: () => ['/app'], repository: async () => 'acme/app', pullRequest: async () => detail }, 'acme/app', 12)).toMatchObject(detail)
})

describe('review wakes detect edited reviews and PR comments while skipping own comments and bot acks', () => {
  const ACK_BODY = '<!-- This is an auto-generated reply by CodeRabbit -->\n<details><summary>✅ Actions performed</summary>\n\nFull review triggered.\n</details>'
  const initialRead: WakePullRequestState = {
    state: 'open',
    title: 'Compact offline list',
    viewer: 'owner',
    reviews: [{ id: 'r0', state: 'commented', author: 'kim', submittedAt: '2026-12-03T06:05:00Z' }],
    comments: [
      { id: 'c_bot', author: 'coderabbitai', body: 'Walkthrough in progress', createdAt: '2026-12-03T06:07:34Z', path: null },
      { id: 'c_own', author: 'owner', body: '@coderabbitai review', createdAt: '2026-12-03T06:08:49Z', path: null }
    ]
  }
  const event = pullRequestWakeEvent({ repo: 'acme/app', number: 2603, on: 'review' }, initialRead, "the person's")
  if ('problem' in event) throw new Error(event.problem)

  it('seeds reviewAfter across both reviews and conversation comments', () => {
    expect(event.reviewAfter).toEqual({ at: '2026-12-03T06:08:49Z', ids: ['c_own'] })
  })

  it.each<[string, Partial<WakePullRequestState>, { kind: string; edited?: boolean; comment?: boolean; reviewer?: string; at?: number } | undefined]>([
    ['unchanged PR does not wake', {}, undefined],
    ['viewer posting another comment does not wake', { comments: [...initialRead.comments!, { id: 'c_own2', author: 'Owner', body: 'ping', createdAt: '2026-12-03T06:10:00Z', path: null }] }, undefined],
    ['viewer lookup failure (viewer: null) skips conversation comments so own comments cannot wake', { viewer: null, comments: [...initialRead.comments!, { id: 'c_own2', author: 'owner', body: 'ping', createdAt: '2026-12-03T06:10:00Z', path: null }] }, undefined],
    ['CodeRabbit review-triggered ack does not wake', { comments: [...initialRead.comments!, { id: 'c_ack', author: 'coderabbitai', body: ACK_BODY, createdAt: '2026-12-03T06:10:00Z', path: null }] }, undefined],
    ['pre-existing CodeRabbit summary edited after wake fires with edit time', { comments: [{ ...initialRead.comments![0]!, body: 'No actionable findings.', editedAt: '2026-12-03T06:14:13Z' }, initialRead.comments![1]!] }, { kind: 'pr', edited: true, comment: true, reviewer: 'coderabbitai', at: Date.parse('2026-12-03T06:14:13Z') }],
    ['new non-viewer comment after wake fires', { comments: [...initialRead.comments!, { id: 'c_new', author: 'coderabbitai', body: 'Action not completed', createdAt: '2026-12-03T06:17:41Z', path: null }] }, { kind: 'pr', comment: true, reviewer: 'coderabbitai', at: Date.parse('2026-12-03T06:17:41Z') }],
    ['pre-existing review edited after wake fires with edit time', { reviews: [{ ...initialRead.reviews![0]!, editedAt: '2026-12-03T06:12:00Z' }] }, { kind: 'pr', edited: true, reviewer: 'kim', at: Date.parse('2026-12-03T06:12:00Z') }]
  ])('%s', (_name, patch, expected) => {
    const happened = pullRequestWakeHappened(event, { ...initialRead, ...patch }, '2026-12-03T06:09:00Z')
    if (!expected) {
      expect(happened).toBeUndefined()
      return
    }
    expect(happened).toBeDefined()
    expect(happened!.at).toBe(expected.at)
    expect(happened!.fired).toMatchObject({ kind: expected.kind, reviewer: expected.reviewer, ...(expected.edited ? { edited: true } : {}), ...(expected.comment ? { comment: true } : {}) })
  })

  it('formats wake labels and notices for updated comments and updated reviews', () => {
    const commentFired = { kind: 'pr' as const, repo: 'acme/app', number: 2603, state: 'review' as const, reviewState: 'commented' as const, reviewer: 'coderabbitai', comment: true, edited: true, title: 'Compact offline list' }
    expect(wakeFiredLabel(commentFired)).toBe('Following up · acme/app#2603 · comment updated')
    const noticeText = wakeInput({ thread: true, brief: 'Read CodeRabbit', setAt: '2026-12-03T06:09:00Z', event, fired: commentFired, chain: 1, clock: () => '06:09' })
    expect(noticeText).toContain('pull request acme/app#2603 has an updated comment.')
    expect(noticeText).toContain('coderabbitai')

    const reviewFired = { kind: 'pr' as const, repo: 'acme/app', number: 2603, state: 'review' as const, reviewState: 'changes_requested' as const, reviewer: 'kim', edited: true }
    expect(wakeFiredLabel(reviewFired)).toBe('Following up · acme/app#2603 · review updated: changes requested')
  })
})


describe('a wake on a thread: its turn (turn), its being done (settled) or its archive (archived)', () => {
  const clock = () => '10:00'
  // `busy`: the hold rule (`childBusy`) and its own wake-ups, as `WakeThreadDeps.busy` reads them; absent when unread.
  const seen: Record<string, WakeThreadState> = {
    running: { state: 'running', title: 'Fix login', runId: 'r1', busy: true },
    'running, its turn saving a run that ended': { state: 'running', title: 'Fix login', runId: 'r1', busy: false, lastRun: { status: 'completed' } },
    'idle with a monitor running': { state: 'idle', title: 'Fix login', lastRun: { status: 'completed' }, busy: true },
    'idle and done': { state: 'idle', title: 'Fix login', lastRun: { status: 'completed' }, busy: false },
    'idle, busy unread': { state: 'idle', title: 'Fix login', lastRun: { status: 'completed' } },
    archived: { state: 'archived', title: 'Fix login' },
    deleted: { state: 'deleted' },
    unreachable: { state: 'unreachable' }
  }
  type On = 'turn' | 'settled' | 'archived' | undefined
  const kept = (on: On, extra: Partial<ThreadWakeEvent> = {}): ThreadWakeEvent => ({ kind: 'thread', threadId: 't1', title: 'Fix login', ...(on && on !== 'turn' ? { on } : {}), ...extra })

  // Setting it, by how the thread stands then. A turn wake is kept without `on`, as older ones are.
  it.each<[string, On, ThreadWakeEvent | string]>([
    ['running', undefined, kept(undefined, { runId: 'r1' })],
    ['running', 'turn', kept('turn', { runId: 'r1' })],
    ['idle with a monitor running', 'turn', "isn't working now"],
    ['running', 'settled', kept('settled')],
    ['idle with a monitor running', 'settled', kept('settled')],
    ['idle and done', 'settled', 'is done now: its last turn ended completed'],
    ['running, its turn saving a run that ended', 'settled', 'is done now'],
    ['idle, busy unread', 'settled', 'is done now'],
    ['running', 'archived', kept('archived')],
    ['idle and done', 'archived', kept('archived')],
    ...(['turn', 'settled', 'archived'] as const).flatMap((on): Array<[string, On, string]> => [
      ['archived', on, 'is archived'],
      ['deleted', on, 'is deleted'],
      ['unreachable', on, 'not available to you']
    ])
  ])('set on a thread %s, on: %s', (state, on, expected) => {
    const event = threadWakeEvent({ threadId: 't1', ...(on ? { on } : {}) }, seen[state], clock)
    if (typeof expected === 'string') expect(event).toEqual({ problem: expect.stringContaining(expected) })
    else expect(event).toEqual(expected)
  })

  it('refuses an on that is not for a thread', () => {
    expect(threadWakeEvent({ threadId: 't1', on: 'merged' as never }, seen.running, clock)).toEqual({ problem: expect.stringContaining('on is settled, turn or archived') })
  })

  // What it waits for, by how the thread stands when looked at.
  const turnWake = kept('turn', { runId: 'r1' })
  const settledWake = kept('settled')
  const archiveWake = kept('archived')
  const finished: BotWakeFired = { kind: 'thread', threadId: 't1', status: 'completed', title: 'Fix login' }
  const done: BotWakeFired = { ...finished, settled: true }
  const archived: BotWakeFired = { kind: 'thread', threadId: 't1', status: 'archived', archived: true, title: 'Fix login' }
  it.each<[string, ThreadWakeEvent, BotWakeFired | undefined]>([
    ['running', turnWake, undefined],
    ['idle with a monitor running', turnWake, finished],
    ['archived', turnWake, { kind: 'ended', reason: 'thread_archived' }],
    ['deleted', turnWake, { kind: 'ended', reason: 'thread_deleted' }],
    ['unreachable', turnWake, { kind: 'ended', reason: 'unreachable' }],
    ['running', settledWake, undefined],
    ['idle with a monitor running', settledWake, undefined],
    ['idle and done', settledWake, done],
    ['running, its turn saving a run that ended', settledWake, done],
    ['idle, busy unread', settledWake, done],
    ['archived', settledWake, archived],
    ['deleted', settledWake, { kind: 'ended', reason: 'thread_deleted' }],
    ['unreachable', settledWake, { kind: 'ended', reason: 'unreachable' }],
    ['running', archiveWake, undefined],
    ['idle and done', archiveWake, undefined],
    ['archived', archiveWake, archived],
    ['deleted', archiveWake, { kind: 'ended', reason: 'thread_deleted' }],
    ['unreachable', archiveWake, { kind: 'ended', reason: 'unreachable' }]
  ])('a thread %s, waiting for %o', (state, event, expected) => {
    expect(threadWakeOutcome(event, seen[state])).toEqual(expected)
  })

  it('reads busy only for a wake on the thread being done, for whom asks, and a turn still saving a run that ended says how that run ended', () => {
    const deps: WakeThreadDeps = { thread: () => ({ name: 'Fix login' }), trashed: () => false, reachable: () => true, working: () => true, lastRun: () => ({ status: 'failed' }), currentRun: () => 'r1' }
    const asked: string[] = []
    const busy = (value: boolean) => (_id: string, from: string) => { asked.push(from); return value }
    expect(wakeThreadState(deps, 'home', 't1', undefined, true)).toEqual({ state: 'running', title: 'Fix login', runId: 'r1' })
    // A wake on a turn or an archive never reads it.
    expect(wakeThreadState({ ...deps, busy: busy(true) }, 'home', 't1')).toEqual({ state: 'running', title: 'Fix login', runId: 'r1' })
    expect(asked).toEqual([])
    expect(wakeThreadState({ ...deps, busy: busy(true) }, 'home', 't1', undefined, true)).toEqual({ state: 'running', title: 'Fix login', runId: 'r1', busy: true })
    expect(wakeThreadState({ ...deps, busy: busy(false) }, 'home', 't1', undefined, true)).toEqual({ state: 'running', title: 'Fix login', runId: 'r1', busy: false, lastRun: { status: 'failed' } })
    expect(asked).toEqual(['home', 'home'])
  })

  it('says which it waits for, and what happened', () => {
    expect([turnWake, settledWake, archiveWake].map(wakeEventLabel)).toEqual(['when "Fix login" finishes', 'when "Fix login" is done', 'when "Fix login" is archived'])
    expect([finished, done, archived].map(wakeFiredLabel)).toEqual(['Following up · "Fix login" finished', 'Following up · "Fix login" done', 'Following up · "Fix login" archived'])
    const say = (event: ThreadWakeEvent, fired: BotWakeFired) => wakeInput({ thread: true, brief: 'Clean up its branch', setAt: '2026-12-03T10:00:00Z', event, fired, clock })
    expect(say(settledWake, done)).toContain('thread t1 is done: its last turn ended (status: completed) and nothing it started still runs or waits.')
    expect(say(settledWake, archived)).toContain('thread t1 was archived.')
    expect(say(archiveWake, archived)).toContain('thread t1 was archived.')
    expect(say(turnWake, finished)).toContain('thread t1 finished its turn (status: completed).')
  })

  it('wakes on the same thread for its turn, its being done and its archive are not duplicates', () => {
    const setAt = '2026-12-03T10:00:00.000Z', dueAt = '2026-12-04T10:00:00.000Z'
    const keys = [kept(undefined), kept('settled'), kept('archived')].map((event) => pendingWakeKey('Check it', event, dueAt, setAt))
    expect(new Set(keys).size).toBe(3)
  })
})
