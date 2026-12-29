// @vitest-environment jsdom
/** The boxes of task lists on a page: which can be ticked, and what one saves. The text saved has every other character as it was. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PullRequestPanelView } from '../../src/renderer/components/PullRequestPanel'
import type { PullRequestChange } from '../../src/shared/pullRequestChanges'
import type { PullRequestDetail } from '../../src/shared/pullRequests'
import { plainPullRequest } from '../fixtures/pullRequestFacts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const identity = { host: 'github.com', nameWithOwner: 'acme/app', number: 7 }
const page = (patch: Partial<PullRequestDetail>, viewer: string | null, canWrite = false) => ({
  ...plainPullRequest, identity, number: 7, title: 'Add the retry button', url: `https://github.com/acme/app/pull/${++serial}`, state: 'open', isDraft: false, checks: 'passing', mergeState: 'clean', reviewDecision: null,
  checkCounts: { passed: 1, failed: 0, pending: 0, waiting: 0, total: 1 }, checkRuns: [], body: '', author: 'ada', headRefName: 'retry', baseRefName: 'main', headSha: 'abc1234def5678',
  headRepository: 'acme/app', baseRepository: 'acme/app', isCrossRepository: false, reviews: [], comments: [], commentsTruncated: false, updatedAt: '2026-10-26T12:00:00Z', mergedAt: null, closedAt: null,
  ...(viewer ? { activity: { viewer, canWrite, behind: null, waitingRuns: [], bots: [], events: [], eventsTruncated: false, threads: {}, reactions: {} } } : {}),
  ...patch
}) as PullRequestDetail
const comment = (id: string, author: string, body: string) => ({
  id, nodeId: `N${id}`, author, authorAssociation: 'MEMBER', body, bodyTruncated: false, createdAt: '2026-10-26T09:00:00Z', edited: false, url: `https://github.com/acme/app/pull/7#${id}`, path: null, line: null, startLine: null, side: null, inReplyTo: null
})

let serial = 0
let host: HTMLDivElement
let root: Root
const change = vi.fn(async (_change: PullRequestChange, _labels?: unknown, _onRefused?: (reason: string, code: string | null) => boolean): Promise<string | null> => null)
const show = (detail: PullRequestDetail) => act(async () => root.render(createElement(PullRequestPanelView, {
  state: { kind: 'ready', detail, staleError: null }, now: Date.parse('2026-10-26T13:00:00Z'), actions: { target: identity, change }
})))
const boxes = () => [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
const press = (box: HTMLInputElement) => act(async () => box.click())

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }))
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe('ticking a box changes that box in the text, and nothing else', () => {
  // `#` stands where the box to press is.
  it.each<[string, string, number]>([
    ['the first of a list', '- [#] one\n- [ ] two', 0],
    ['one with the same words as another', '- [ ] same\n- [ ] same\n- [#] same', 2],
    ['one in another task', '- [x] one\n  - [ ] in it\n  - [#] also in it\n- [ ] two', 2],
    ['line ends as GitHub’s own editor writes them', 'Intro\r\n\r\n- [x] one\r\n- [#] two\r\n', 1],
    ['a numbered list, with paragraphs in it', '1. [ ] one\n\n   more of it\n\n2. [#] two', 1],
    ['a quoted list', '> Before\n> - [#] quoted', 0],
    ['a list in a folded part', '<details><summary>More</summary>\n\n* [#] folded\n\n</details>', 0],
    ['after comments that are not shown, one with a box', '<!-- Fill this in:\n- [ ] not shown -->\n\n- [ ] one\n<!-- - [ ] nor this -->\n- [#] two', 1],
    ['after boxes in code', '`- [ ] code`\n\n```md\n- [ ] in a fence\n```\n\n+ [#] two', 0]
  ])('%s', async (_name, text, index) => {
    const from = text.replace('#', ' ')
    await show(page({ body: from }, 'ada'))
    await press(boxes()[index])
    expect(change.mock.calls.map(([sent]) => sent)).toEqual([{ type: 'text', body: { from, to: text.replace('#', 'x') } }])
    await show(page({ body: text.replace('#', 'X') }, 'ada'))
    await press(boxes()[index])
    expect(change.mock.lastCall![0]).toEqual({ type: 'text', body: { from: text.replace('#', 'X'), to: from } })
  })

  it('in your own comment, through the edit of that comment', async () => {
    await show(page({ comments: [comment('1', 'grace', '- [ ] hers'), comment('2', 'Ada', '- [ ] mine')] }, 'ada', true))
    expect(boxes().map(({ disabled }) => disabled)).toEqual([true, false])
    await press(boxes()[1])
    expect(change.mock.calls.map(([sent]) => sent)).toEqual([{ type: 'edit', remark: 'N2', from: '- [ ] mine', to: '- [x] mine' }])
  })
})

it.each<[string, PullRequestDetail]>([
  ['someone else’s, without write access', page({ body: '- [ ] one' }, 'grace')],
  ['who looks is not known', page({ body: '- [ ] one' }, null)],
  ['the text was cut when it was read', page({ body: '- [ ] one', bodyTruncated: true }, 'ada')],
  ['the box was written in HTML', page({ body: '<ul><li class="task-list-item"><input type="checkbox"> one</li></ul>' }, 'ada')]
])('is only read where it can’t be saved: %s', async (_name, detail) => {
  await show(detail)
  expect(boxes().map(({ disabled }) => disabled)).toEqual([true])
})

it('says that the text changed on GitHub meanwhile, and any other reason in its own words', async () => {
  await show(page({ body: '- [ ] one' }, 'grace', true))
  change.mockImplementationOnce(async (_change, _labels, onRefused) => { onRefused!('It changed.', 'pull_request_text_changed'); return 'It changed.' })
  await press(boxes()[0])
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('The text changed on GitHub before this was saved. Tick the box again in the new text.')
  change.mockImplementationOnce(async (_change, _labels, onRefused) => { onRefused!('No network.', null); return 'No network.' })
  await press(boxes()[0])
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('No network.')
  await press(boxes()[0])
  expect(host.querySelector('[role="alert"]')).toBeNull()
})
