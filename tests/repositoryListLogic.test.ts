import { describe, expect, it } from 'vitest'
import { filterText, FIRST_VIEW, linkedPage, listFilter, listGroups, numberedPage, rowDetails, savedView, withKind } from '../src/renderer/components/repositoryLists/repositoryListLogic'
import type { ListedIssue, ListedPullRequest, ListedRow, RepositoryListRead } from '../src/shared/repositoryLists'

const REPOSITORY = { host: 'github.com', nameWithOwner: 'acme/app' }
const NOW = Date.parse('2026-12-20T12:00:00Z')
const pull = (number: number, patch: Partial<ListedPullRequest> = {}): ListedPullRequest => ({
  kind: 'pull', number, title: `Change ${number}`, url: `https://github.com/acme/app/pull/${number}`, author: 'ada', labels: [], state: 'open', isDraft: false, headRefName: `change-${number}`,
  updatedAt: '2026-12-20T10:00:00Z', mergedAt: null, reviewDecision: null, mergeState: 'clean', checkCounts: { passed: 0, failed: 0, pending: 0, waiting: 0, total: 0 }, ...patch
})
const issue = (number: number, patch: Partial<ListedIssue> = {}): ListedIssue => ({
  kind: 'issue', number, title: `Issue ${number}`, url: `https://github.com/acme/app/issues/${number}`, author: 'ada', labels: [], state: 'open', stateReason: null,
  createdAt: '2026-12-18T12:00:00Z', closedAt: null, pullRequests: [], ...patch
})

describe('pasting a link or a number', () => {
  it.each<[string, object | null]>([
    ['https://github.com/acme/app/pull/12', { nameWithOwner: 'acme/app', number: 12 }],
    ['https://github.com/shadcn-ui/ui/issues/9?x=1#issuecomment-3', { nameWithOwner: 'shadcn-ui/ui', number: 9, kind: 'issue' }],
    ['  https://github.com/acme/app/pull/12/files ', { number: 12 }],
    ['https://ghe.example.com/acme/app/pull/12', null],
    ['https://example.com/acme/app/pull/12', null],
    ['https://github.com/acme/app', null],
    ['fix the lamp', null]
  ])('%s', (text, expected) => {
    const page = linkedPage(text, REPOSITORY)
    if (expected) expect(page).toMatchObject(expected)
    else expect(page).toBeNull()
  })

  it('opens a link to the repository\'s own host', () => {
    expect(linkedPage('https://ghe.example.com/acme/app/pull/12', { host: 'GHE.example.com', nameWithOwner: 'acme/app' })).toMatchObject({ host: 'ghe.example.com', number: 12 })
  })

  it('a number is the row with it, else asked as an issue, which may turn out to be a pull request', () => {
    expect(numberedPage('#12', REPOSITORY, [pull(12)])).toEqual({ ...REPOSITORY, number: 12, title: 'Change 12' })
    expect(numberedPage(' 4353 ', REPOSITORY, [pull(12)])).toEqual({ ...REPOSITORY, number: 4353, kind: 'issue' })
    for (const words of ['0', '12a', '1.5', '#', '', '12 34']) expect(numberedPage(words, REPOSITORY, [pull(12)])).toBeNull()
    expect(numberedPage('12', null, [])).toBeNull()
  })
})

describe('what a project\'s lists showed last', () => {
  it('comes back with its filter, and anything else in it is as at first', () => {
    expect(savedView({ kind: 'issues', state: 'closed', mine: true, label: 'bug' })).toEqual({ kind: 'issues', text: '', state: 'closed', mine: true, label: 'bug' })
    for (const broken of [null, 'x', [], { kind: 'gists', state: 'odd', mine: 'yes', label: 3 }, { kind: 'issues', state: 'merged' }]) expect(listFilter(savedView(broken))).toBeNull()
  })

  it('says its filter in words, and going to issues never asks for merged ones', () => {
    expect(filterText({ ...FIRST_VIEW, text: 'lamp' })).toBeNull()
    expect(filterText({ ...FIRST_VIEW, state: 'merged', mine: true, label: 'bug' })).toBe('Merged, by me, bug')
    expect(filterText({ ...FIRST_VIEW, mine: true })).toBe('By me')
    expect(listFilter(withKind({ ...FIRST_VIEW, state: 'merged' }, 'issues'))).toEqual({ state: 'closed' })
  })
})

const read = (parts: RepositoryListRead['parts']): RepositoryListRead => ({ repository: REPOSITORY, viewer: 'me', open: { pulls: 0, issues: 0 }, parts })
/** As it is read: without rows only the count, and then no cursor. */
const part = (rows: ListedRow[], total = rows.length) => ({ rows, total, after: rows.length > 0 && total > rows.length ? 'next' : null })

describe('the groups of a list', () => {
  it('count what the repository has, not only the rows that were read, and leave out empty ones', () => {
    const groups = listGroups(read({ yours: part([pull(1, { checkCounts: { passed: 0, failed: 0, pending: 1, waiting: 0, total: 1 } })]), asked: part([]), open: part([pull(2), pull(3)], 44), recent: part([], 508) }), 'pulls')
    expect(groups.map(({ title, count, rows, more }) => [title, count, rows.length, more])).toEqual([
      ['Waiting on others', '45', 3, { part: 'open', count: 30 }],
      ['Merged this week', '508', 0, null]
    ])
  })

  it('say that more may wait on the person while not all of theirs was read', () => {
    const [you] = listGroups(read({ yours: part([pull(1)], 40), asked: part([]), open: part([]), recent: part([]) }), 'pulls')
    expect(you).toMatchObject({ title: 'Waiting on you', count: '1+', more: { part: 'yours', count: 30 } })
  })

  it('of issues: assigned, open, closed', () => {
    const groups = listGroups(read({ yours: part([issue(1)]), open: part([issue(2)], 12), recent: part([], 3) }), 'issues')
    expect(groups.map(({ title, count, more }) => [title, count, more?.count])).toEqual([['Assigned to you', '1', undefined], ['Open', '12', 11], ['Closed this week', '3', undefined]])
  })
})

it('the line under a title puts first what matters most', () => {
  expect(rowDetails(pull(1), NOW)).toEqual(['2h ago', 'change-1'])
  expect(rowDetails(pull(1, { state: 'merged', mergedAt: '2026-12-19T12:00:00Z' }), NOW)).toEqual(['merged 1d ago', 'change-1'])
  expect(rowDetails(issue(1, { pullRequests: [{ number: 9, url: '', repository: 'acme/app' }] }), NOW)).toEqual(['opened 2d ago', 'linked #9'])
  expect(rowDetails(issue(1, { state: 'closed', stateReason: 'not_planned', closedAt: '2026-12-19T12:00:00Z' }), NOW)).toEqual(['not planned 1d ago'])
})
