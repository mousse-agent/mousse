import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PullRequestMarkdown, openExternalUrl } from '../src/renderer/components/PullRequestMarkdown'
import { PullRequestPanelView } from '../src/renderer/components/PullRequestPanel'
import { commentFileLink, commentFileTarget, inlineImageUrl, remarkLink, safeWebUrl, summarizeReviewers, type PullRequestPanelState } from '../src/renderer/components/pullRequestPanelLogic'
import type { PullRequestComment, PullRequestDetail, PullRequestReview } from '../src/shared/pullRequests'
import { plainPullRequest } from './fixtures/pullRequestFacts'

const comment = (id: string, patch: Partial<PullRequestComment> = {}): PullRequestComment => ({
  id,
  author: 'grace',
  authorAssociation: 'MEMBER',
  body: `Comment ${id}`,
  bodyTruncated: false,
  createdAt: '2026-10-26T09:00:00Z',
  edited: false,
  url: `https://example.test/acme/app/pull/7#discussion_r${id}`,
  path: 'src/a.ts',
  line: 14,
  startLine: null,
  side: 'RIGHT',
  inReplyTo: null,
  ...patch
})

const conversation = (id: string, patch: Partial<PullRequestComment> = {}): PullRequestComment =>
  comment(id, { path: null, line: null, side: null, url: `https://example.test/acme/app/pull/7#issuecomment-${id}`, ...patch })

const detail = (patch: Partial<PullRequestDetail> = {}): PullRequestDetail => ({
  number: 7,
  title: 'Add the retry button',
  url: 'https://example.test/acme/app/pull/7',
  state: 'open',
  isDraft: false,
  checks: 'passing',
  checkCounts: { passed: 1, failed: 0, pending: 0, waiting: 0, total: 1 },
  identity: { host: 'example.test', nameWithOwner: 'acme/app', number: 7 },
  body: '',
  author: 'ada',
  headRefName: 'feature/retry',
  baseRefName: 'main',
  headSha: 'abc1234def5678',
  headRepository: 'acme/app',
  baseRepository: 'acme/app',
  isCrossRepository: false,
  reviewDecision: null,
  reviews: [],
  comments: [],
  commentsTruncated: false,
  ...plainPullRequest,
  checkRuns: [],
  updatedAt: '2026-10-26T12:00:00Z',
  mergedAt: null,
  closedAt: null,
  ...patch
})

const NOW = Date.parse('2026-10-26T10:00:00Z')
const render = (state: PullRequestPanelState, props: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(PullRequestPanelView, { state, now: NOW, ...props }))
const ready = (value: PullRequestDetail, staleError: string | null = null): PullRequestPanelState => ({ kind: 'ready', detail: value, staleError })
const count = (html: string, needle: string) => html.split(needle).length - 1

describe('what the panel shows', () => {
  const found = { state: 'found' as const, pullRequest: detail() }

  it('escapes a host message instead of rendering it', () => {
    const html = render({ kind: 'error', message: '<img src=x onerror=alert(1)>', number: 7 })
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
  })
})

describe('which reviews are listed under a reviewer', () => {
  it.each<[string, PullRequestReview['state'], string, boolean]>([
    ['a comment review that only carries line comments', 'commented', '', false],
    ['one whose text is only an HTML comment', 'commented', '<!-- made by a bot -->\n', false],
    ['a comment review with words', 'commented', 'Looks close.', true],
    ['an approval without words', 'approved', '', true],
    ['a request for changes without words', 'changes_requested', '', true],
    ['a dismissed review without words', 'dismissed', '', true]
  ])('%s', (_name, state, body, listed) => {
    const review: PullRequestReview = { id: 'r1', author: 'grace', authorAssociation: 'MEMBER', state, body, bodyTruncated: false, submittedAt: '2026-10-26T09:00:00Z', outdated: false, edited: false, url: 'https://example.test/r1' }
    const [summary] = summarizeReviewers([review], [comment('1')])
    expect(summary.reviews.map(({ id }) => id)).toEqual(listed ? ['r1'] : [])
    expect(summary).toMatchObject({ verdict: state, reviewCount: 1, lineComments: 1 })
  })
})

describe('opening a file at a line from a comment', () => {
  it('refuses a path that is not inside the repository', () => {
    for (const path of ['/etc/passwd', '../secrets.txt', 'src/../../x', 'C:\\Windows\\win.ini', 'C:/Windows/win.ini', 'a\\b', '', 'a\0b']) {
      expect(commentFileTarget(comment('x', { path }))).toBeNull()
    }
    expect(commentFileTarget(conversation('c1'))).toBeNull()
    expect(commentFileLink(comment('x', { path: '../x' }))).toBeNull()
  })
})

describe('where a link in a description or comment leads', () => {
  const page = { url: 'https://github.com/acme/app/pull/7', repository: 'acme/app', ref: 'abc123' }
  const file = (path: string, line?: number) => ({
    url: `https://github.com/acme/app/blob/abc123/${path.replace(/ /g, '%20')}${line ? `#L${line}` : ''}`,
    file: line ? { path, line } : { path }
  })
  it.each([
    ['docs/guide.md', file('docs/guide.md')],
    ['./docs/guide.md#setup', file('docs/guide.md')],
    ['/docs/my%20guide.md', file('docs/my guide.md')],
    ['src/a.ts#L12-L20', file('src/a.ts', 12)],
    ['src/a.ts:12:3', file('src/a.ts', 12)],
    // Out of the pull request's own page, as a browser reads them.
    ['../issues/3', { url: 'https://github.com/acme/app/issues/3' }],
    ['../blob/main/docs/guide.md', { url: 'https://github.com/acme/app/blob/main/docs/guide.md' }],
    ['/Acme/App/wiki', { url: 'https://github.com/Acme/App/wiki' }],
    ['/other/lib/issues/3', { url: 'https://github.com/other/lib/issues/3' }],
    ['https://example.test/a', { url: 'https://example.test/a' }],
    // Only text: nothing to open, or something a comment must never open.
    ['#heading', null],
    ['javascript:alert(1)', null],
    ['mailto:a@b.test', null],
    ['file:///etc/passwd', null],
    ['C:\\Windows\\win.ini', null],
    ['docs/../../secrets.txt', null],
    ['docs/%2e%2e/%2e%2e/secrets.txt', null],
    ['', null]
  ])('%s', (href, expected) => {
    expect(remarkLink(href, page)).toEqual(expected)
  })
})

describe('comment text is rendered safely', () => {
  it('drops raw HTML instead of injecting it', () => {
    const html = renderToStaticMarkup(createElement(PullRequestMarkdown, {
      text: 'Hi <script>alert(1)</script><b onclick="x()">bold</b> <iframe src="https://evil.test"></iframe>\n\n<div style="x">block</div>'
    }))
    expect(html).not.toMatch(/<script|<iframe|<div style|<b |onclick/i)
    expect(html).toContain('Hi')
  })

  it('opens links in the browser, and shows any other kind of link as plain text', () => {
    const html = renderToStaticMarkup(createElement(PullRequestMarkdown, {
      text: '[docs](https://example.test/docs) [bad](javascript:alert(1)) [mail](mailto:a@b.test) [rel](/acme/app/issues/3) [data](data:text/html,x)'
    }))
    expect(html).toMatch(/<a href="https:\/\/example\.test\/docs" target="_blank" rel="noopener noreferrer">docs<\/a>/)
    expect(html).not.toMatch(/javascript:|mailto:|data:text/)
    expect(html).toContain('bad')
    expect(html).toContain('mail')
    expect(count(html, '<a ')).toBe(1)
  })

  it('draws images from GitHub inline and leaves every other image a link', () => {
    const html = renderToStaticMarkup(createElement(PullRequestMarkdown, {
      text: [
        '![before](https://github.com/user-attachments/assets/abc)',
        '![raw](https://raw.githubusercontent.com/o/r/main/a.png)',
        '![tracker](https://example.test/a.png)',
        '![plain](http://github.com/user-attachments/assets/abc)',
        '![x](data:image/png;base64,AAAA)',
        '<img src="https://example.test/b.png" onerror="x()">'
      ].join('\n\n')
    }))
    expect(count(html, '<img ')).toBe(2)
    expect(html).toContain('src="https://github.com/user-attachments/assets/abc"')
    expect(html).toContain('src="https://raw.githubusercontent.com/o/r/main/a.png"')
    expect(html).toContain('Image: tracker · External image not loaded · <a href="https://example.test/a.png" target="_blank" rel="noopener noreferrer">Open image in browser</a>')
    expect(html).toContain('Image: plain · External image not loaded')
    expect(html).not.toContain('src="https://example.test')
    expect(html).not.toContain('onerror')
    expect(html).not.toContain('data:image')
    expect(html).toContain('(not shown)')
  })

  it('draws a pasted outside GIF with parentheses through camo and leaves a rejected proxy as a link', () => {
    const original = 'https://example.test/demo(1).gif'
    const normalized = 'https://example.test/demo%281%29.gif'
    const camo = 'https://camo.githubusercontent.com/gif/image'
    const rejected = 'https://camo.githubusercontent.com.example.test/other.gif'
    const html = render(ready(detail({
      body: `<img src="${original}" alt="animation">

<img src="https://example.test/other.gif" alt="other">`,
      imageProxies: { [normalized]: camo, 'https://example.test/other.gif': rejected }
    })))
    expect(count(html, '<img ')).toBe(1)
    expect(html).toContain(`src="${camo}"`)
    expect(html).toMatch(/referrerpolicy="no-referrer"/i)
    expect(html).not.toContain('src="https://example.test')
    expect(html).not.toContain(`src="${rejected}"`)
    expect(html).toContain('Image: other · External image not loaded')
    expect(html).toContain('href="https://example.test/other.gif"')
  })

  it.each([
    ['https://github.com/user-attachments/assets/abc', true],
    ['https://github.com/owner/repo/assets/12/abc', true],
    ['https://private-user-images.githubusercontent.com/1/a.png?jwt=x', true],
    ['https://github.com/owner/repo/blob/main/a.png', false],
    ['https://evilgithubusercontent.com/a.png', false],
    ['https://githubusercontent.com.example.test/a.png', false],
    ['http://raw.githubusercontent.com/a.png', false],
    ['javascript:alert(1)', false]
  ])('draws %s inline: %s', (url, inline) => {
    expect(inlineImageUrl(url) !== null).toBe(inline)
  })

  it('reads only the image URL and alt text from pasted HTML', () => {
    const html = renderToStaticMarkup(createElement(PullRequestMarkdown, {
      text: [
        '<p><img width="300" alt="the [bug]" src="https://raw.githubusercontent.com/o/r/main/a(1).png" srcset="https://example.test/large.png" onerror="x()" /></p>',
        '<img src="javascript:alert(1)">',
        '<script><img src="https://raw.githubusercontent.com/o/r/main/hidden.png"></script>',
        '<!-- <img src="https://raw.githubusercontent.com/o/r/main/comment.png"> -->'
      ].join('\n\n')
    }))
    expect(count(html, '<img ')).toBe(1)
    expect(html).toContain('src="https://raw.githubusercontent.com/o/r/main/a%281%29.png"')
    expect(html).toContain('alt="the [bug]"')
    expect(html).not.toMatch(/width=|srcset=|onerror=|javascript:|hidden\.png|comment\.png/i)
  })

  it('accepts only web addresses', () => {
    expect(safeWebUrl('https://example.test/a?b=1')).toBe('https://example.test/a?b=1')
    expect(safeWebUrl('http://example.test')).toBe('http://example.test/')
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'file:///x', 'mailto:a@b.test', '//example.test', '/rel', '', null, undefined]) {
      expect(safeWebUrl(bad)).toBeNull()
    }
  })

  describe('opening a link', () => {
    afterEach(() => vi.unstubAllGlobals())
    it('hands a web address to the browser without an opener, and ignores anything else', () => {
      const open = vi.fn()
      vi.stubGlobal('window', { open })
      openExternalUrl('https://example.test/x')
      expect(open).toHaveBeenCalledWith('https://example.test/x', '_blank', 'noopener,noreferrer')
      openExternalUrl('javascript:alert(1)')
      expect(open).toHaveBeenCalledTimes(1)
    })
  })
})
