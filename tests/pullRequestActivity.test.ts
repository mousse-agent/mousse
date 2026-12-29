import { describe, expect, it } from 'vitest'
import {
  activityEntries, botTest, DEFAULT_FILTER, filterActivity, foldActivity, headMoved, holdsRemark, newCommitsLine, remarkParts, withShownHead, withSuggestedLines, type ActivityFilter, type ActivityThread
} from '../src/renderer/components/pullRequestActivityLogic'
import type { PageActivity, PageEvent, RemarkThread } from '../src/shared/pullRequestRemarks'
import type { PullRequestComment, PullRequestDetail, PullRequestReview } from '../src/shared/pullRequests'
import { plainPullRequest } from './fixtures/pullRequestFacts'

const at = (minute: number) => new Date(Date.UTC(2026, 11, 29, 9, minute)).toISOString()
const comment = (id: string, author: string, minute: number, patch: Partial<PullRequestComment> = {}): PullRequestComment => ({
  id, author, authorAssociation: 'MEMBER', body: `Words of ${id}`, bodyTruncated: false, createdAt: at(minute), edited: false, url: `https://github.com/acme/app/pull/7#${id}`, path: null, line: null, startLine: null, side: null, inReplyTo: null, ...patch
})
const onLine = (id: string, author: string, minute: number, inReplyTo: string | null = null) => comment(id, author, minute, { path: 'src/a.ts', line: 3, side: 'RIGHT', inReplyTo })
const review = (id: string, author: string, minute: number, state: PullRequestReview['state'] = 'commented', body = ''): PullRequestReview =>
  ({ id, author, authorAssociation: 'MEMBER', state, body, bodyTruncated: false, submittedAt: at(minute), outdated: false, edited: false, url: `https://github.com/acme/app/pull/7#${id}` })
const thread = (reviewId: string | null, resolved = false): RemarkThread => ({ id: `T${reviewId}`, reviewId, resolved, resolvedBy: null, outdated: false, canResolve: true, canReply: true })
const commit = (sha: string, minute: number): PageEvent => ({ id: sha, at: at(minute), actor: 'ada', type: 'commit', sha, title: `Commit ${sha}` })
const around = (patch: Partial<PageActivity> = {}): PageActivity => ({ viewer: 'ada', bots: ['helper'], events: [], eventsTruncated: false, threads: {}, reactions: {}, ...patch })

/** What a person sees, one word per row. */
const rows = (page: Parameters<typeof activityEntries>[0], filter: Partial<ActivityFilter> = {}, keep: string | null = null) => {
  const { entries, hidden } = filterActivity(activityEntries(page), { ...DEFAULT_FILTER, ...filter }, botTest(page.activity), keep)
  return { rows: foldActivity(entries).map((row) => (row.type === 'comments' ? `${row.comments.length} comments` : row.type === 'commits' ? `${row.commits.length} commits` : row.type === 'review' ? `${row.key}(${row.threads.map(({ key }) => key)})` : row.key)), hidden }
}

describe('what is in the list, and what it says is hidden', () => {
  const page = {
    comments: [comment('c1', 'mira', 1), comment('c2', 'helper', 2), onLine('l1', 'mira', 5), onLine('l1b', 'ada', 9, 'l1'), onLine('l2', 'helper[bot]', 6), onLine('l3', 'helper[bot]', 6), onLine('l3b', 'ada', 8, 'l3'), onLine('l4', 'mira', 4)],
    reviews: [review('r1', 'mira', 5, 'changes_requested'), review('r2', 'helper', 6, 'commented', 'Summary'), review('r3', 'mira', 4), review('r4', 'ada', 9)],
    activity: around({ events: [commit('a', 3)], threads: { l1: thread('r1'), l2: thread('r2'), l3: thread('r2'), l4: thread('r3', true) } })
  }

  it.each<[string, Partial<ActivityFilter>, string | null, string[], number]>([
    // A bot's thread a person answered in stays, without the bot's review. A wordless review (r3, r4) is no row of its own.
    ['bots are left out at first', {}, null, ['c1', '1 commits', 'l4', 'r1(l1)', 'l3'], 3],
    ['with bots', { bots: true }, null, ['c1', 'c2', '1 commits', 'l4', 'r1(l1)', 'r2(l2,l3)'], 0],
    ['without resolved threads', { resolved: false }, null, ['c1', '1 commits', 'r1(l1)', 'l3'], 4],
    ['only commits', { remarks: false }, null, ['1 commits'], 8],
    ['a link leads to a hidden one', {}, 'c2', ['c1', 'c2', '1 commits', 'l4', 'r1(l1)', 'l3'], 2]
  ])('%s', (_name, filter, keep, expected, hidden) => {
    expect(rows(page, filter, keep)).toEqual({ rows: expected, hidden })
  })

  it('still has every comment and review when what is around them could not be read', () => {
    expect(rows({ comments: page.comments, reviews: page.reviews }, { bots: true })).toEqual({ rows: ['c1', 'c2', 'l4', 'l1', 'r1()', 'l2', 'l3', 'r2()'], hidden: 0 })
  })
})

describe('a run of comments', () => {
  const comments = Array.from({ length: 9 }, (_, index) => comment(`c${index}`, index % 2 ? 'ada' : 'mira', index))
  it.each<[string, PageEvent[], string[]]>([
    ['folds once the page went on after it', [commit('a', 30)], ['4 comments', 'c4', 'c5', 'c6', 'c7', 'c8', '1 commits']],
    ['folds before a push, and shows the ones after it', [commit('a', 5)], ['6 comments', '1 commits', 'c6', 'c7', 'c8']],
    ['of three before a push shows whole', [commit('a', 2)], ['c0', 'c1', 'c2', '1 commits', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8']]
  ])('%s', (_name, events, expected) => {
    expect(rows({ comments, activity: around({ events: events.map((event) => ({ ...event, at: new Date(Date.parse(event.at) + 1).toISOString() })) }) }).rows).toEqual(expected)
  })

  it('that is folded is found by a link into it', () => {
    const folded = foldActivity(activityEntries({ comments, activity: around({ events: [commit('a', 30)] }) }))
    expect(folded.filter((row) => holdsRemark(row, 'c2')).map(({ type }) => type)).toEqual(['comments'])
  })
})

describe('a suggested change', () => {
  const about = (lines: string[], startLine: number | null, line: number): Pick<ActivityThread, 'root'> => ({ root: { ...onLine('l1', 'mira', 1), startLine, line, code: { lines, oldStart: 10, newStart: 10 } } })
  const text = (parts: ReturnType<typeof remarkParts>) => parts.map((part) => (part.type === 'text' ? part.text.trim() : part.lines.map(({ kind, oldLine, newLine, text: words }) => `${kind === 'added' ? `+${newLine}` : `-${oldLine}`} ${words}`)))
  it.each<[string, string, ReturnType<typeof about>, unknown[]]>([
    ['takes out the line it is on', 'Use this:\n```suggestion\nnew\n```\nThanks', about([' a', '-old', '+b'], null, 11), ['Use this:', ['-11 b', '+11 new'], 'Thanks']],
    ['takes out every line of its range', '```suggestion\none\ntwo\n```', about([' a', '+b', '+c'], 11, 12), [['-11 b', '-12 c', '+11 one', '+12 two']]],
    ['that is empty deletes the line', '```suggestion\n```', about([' a', '+b'], null, 11), [['-11 b']]],
    ['with a fence in it keeps it', '````suggestion\n```js\n````', about([' a', '+b'], null, 11), [['-11 b', '+11 ```js']]],
    ['whose end never comes stays text', '```suggestion\nnew', about([' a', '+b'], null, 11), ['```suggestion\nnew']]
  ])('%s', (_name, body, on, expected) => {
    expect(text(remarkParts(body, on))).toEqual(expected)
  })
})

describe('a suggested change written into the file', () => {
  const on = (lines: string[], patch: Partial<ActivityThread['root']>): Pick<ActivityThread, 'root'> =>
    ({ root: { ...onLine('l1', 'mira', 1), code: { lines, oldStart: 90, newStart: 90 }, ...patch } })
  // `null`: nothing is written. `'no button'`: it can't work, so it isn't offered.
  it.each<[string, string, ReturnType<typeof on>, string, string | null]>([
    ['at the line it is on now, not where it was when it was made', 'B', on([' a', '+b'], { line: 2 }), 'a\nb\nc\n', 'a\nB\nc\n'],
    ['over its whole range, with more lines', 'B\nBB\nC', on(['+b', '+c'], { startLine: 2, line: 3 }), 'a\nb\nc\nd\n', 'a\nB\nBB\nC\nd\n'],
    ['with the line endings of the file', 'B\nBB', on(['+b\r'], { line: 2 }), 'a\r\nb\r\nc\r\n', 'a\r\nB\r\nBB\r\nc\r\n'],
    ['when the host sends other line endings', 'B\r\nBB', on(['+b'], { line: 1 }), 'b\nc\n', 'B\nBB\nc\n'],
    ['at the end of a file without a last line ending', 'B\nBB', on(['+b'], { line: 2 }), 'a\r\nb', 'a\r\nB\r\nBB'],
    ['that only takes out a line', '', on(['+b'], { line: 2 }), 'a\nb\nc\n', 'a\nc\n'],
    ['that is there already', 'B', on(['+b'], { line: 2 }), 'a\nB\nc\n', 'a\nB\nc\n'],
    ['not when a line differs, by a space too', 'B', on(['+b', '+c'], { startLine: 2, line: 3 }), 'a\nb\nc \n', null],
    ['not when the lines moved', 'B', on(['+b'], { line: 2 }), 'new\na\nb\n', null],
    ['not past the end of the file', 'B', on(['+b'], { line: 9 }), 'a\nb\n', null],
    ['not on lines the pull request no longer has', 'B', on(['+b'], { line: null }), 'b\n', 'no button'],
    ['not on the old side', 'B', on(['-b'], { side: 'LEFT', line: 1 }), 'b\n', 'no button'],
    ['not when only some of its lines were read', 'B', on(['+c'], { startLine: 1, line: 3 }), 'a\nb\nc\n', 'no button'],
    ['not when a line was cut', 'B', on([`+${'b'.repeat(239)}`], { line: 1 }), `${'b'.repeat(300)}\n`, 'no button']
  ])('%s', (_name, added, thread, file, expected) => {
    const part = remarkParts(`\`\`\`suggestion\n${added && `${added}\n`}\`\`\``, thread)[0]!
    const edit = part.type === 'suggestion' ? part.edit : undefined
    expect(edit === null ? 'no button' : withSuggestedLines(file, edit!)).toBe(expected)
  })
})

describe('commits that came in while the page was open', () => {
  const detail = (headSha: string, shas: string[], patch: Partial<PullRequestDetail> = {}) => ({
    ...plainPullRequest, number: 7, state: 'open', headSha, checks: 'passing', checkRuns: [], comments: [], reviews: [], activity: around({ events: shas.map((sha, index) => commit(sha, index)) }), ...patch
  }) as unknown as PullRequestDetail
  const shown = detail('b', ['a', 'b'], { checks: 'failing', mergeState: 'blocked' })

  it('change nothing of the code that is shown, so a merge from the page is for the commit that was read', () => {
    const latest = detail('d', ['a', 'b', 'c', 'd'], { mergeState: 'clean', comments: [comment('c1', 'mira', 1)] })
    expect(headMoved(shown, latest)).toBe(true)
    const page = withShownHead(shown, latest)
    expect(page).toMatchObject({ headSha: 'b', checks: 'failing', mergeState: 'blocked', comments: [{ id: 'c1' }] })
    expect(page.activity!.events.map(({ id }) => id)).toEqual(['a', 'b'])
    expect(newCommitsLine(shown, latest)).toMatch(/^2 new commits/)
  })

  it.each<[string, PullRequestDetail, boolean]>([
    ['the same commit', detail('b', ['a', 'b']), false],
    ['merged meanwhile', detail('d', ['a', 'b', 'd'], { state: 'merged' }), false],
    ['a commit that is not known', detail('', []), false],
    ['rewritten commits', detail('z', ['y', 'z']), true]
  ])('%s', (_name, latest, held) => {
    expect(headMoved(shown, latest)).toBe(held)
    if (held) expect(newCommitsLine(shown, latest)).not.toMatch(/\d/)
  })
})
