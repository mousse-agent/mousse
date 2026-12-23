/**
 * What a bot's wakes read from the rest of Mousse: a thread as it stands (gone, out of sight, archived, working, idle),
 * a pull request through the owner's project of that repository, and how a bot names a pull request. A wake on a thread
 * is decided here for bots and threads alike: on its turn's end, or on its archive.
 */
import { describe, expect, it } from 'vitest'
import { pullRequestStateOf, pullRequestWakeEvent, pullRequestWakeHappened, type WakePullRequestState, type WakeThreadState } from '../../src/mms/bots/wakeSources'
import { pendingWakeKey, pullRequestOf, type BotWakeEvent, type BotWakeFired } from '../../src/shared/bots/personal/wakes'

type ThreadWakeEvent = Extract<BotWakeEvent, { kind: 'thread' }>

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

  // What it waits for, by how the thread stands when looked at.
  const turnWake = kept('turn', { runId: 'r1' })
  const settledWake = kept('settled')
  const archiveWake = kept('archived')
  const finished: BotWakeFired = { kind: 'thread', threadId: 't1', status: 'completed', title: 'Fix login' }
  const done: BotWakeFired = { ...finished, settled: true }
  const archived: BotWakeFired = { kind: 'thread', threadId: 't1', status: 'archived', archived: true, title: 'Fix login' }

  it('wakes on the same thread for its turn, its being done and its archive are not duplicates', () => {
    const setAt = '2026-12-03T10:00:00.000Z', dueAt = '2026-12-04T10:00:00.000Z'
    const keys = [kept(undefined), kept('settled'), kept('archived')].map((event) => pendingWakeKey('Check it', event, dueAt, setAt))
    expect(new Set(keys).size).toBe(3)
  })
})
