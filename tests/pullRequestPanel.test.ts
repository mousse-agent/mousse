import { createElement } from 'react'
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PullRequestMarkdown, RemarkLinksContext } from '../src/renderer/components/PullRequestMarkdown'
import { RemarkMediaProvider } from '../src/renderer/components/PullRequestMedia'
import { PullRequestPanelView } from '../src/renderer/components/PullRequestPanel'
import { commentFileLink, commentFileTarget, inlineMediaUrl, openExternalUrl, remarkLink, safeWebUrl, signedAddressEnded, summarizeReviewers, type PullRequestPanelState } from '../src/renderer/components/pullRequestPanelLogic'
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

/** Every element of `html`, as a browser reads it. */
function elementsOf(html: string): DefaultTreeAdapterTypes.Element[] {
  const below = (node: DefaultTreeAdapterTypes.Node): DefaultTreeAdapterTypes.Element[] => [
    ...('tagName' in node ? [node] : []),
    ...('childNodes' in node ? node.childNodes.flatMap(below) : [])
  ]
  return below(parseFragment(html))
}

describe('what a remark links in plain words', () => {
  const page = { url: 'https://github.com/acme/app/pull/7', repository: 'acme/app', ref: 'abc123', onOpen: () => undefined }
  const linksOf = (text: string) => elementsOf(renderToStaticMarkup(createElement(RemarkLinksContext.Provider, { value: page }, createElement(PullRequestMarkdown, { text }))))
    .filter(({ tagName }) => tagName === 'a')
    .map(({ attrs, childNodes }) => [(childNodes[0] as DefaultTreeAdapterTypes.TextNode).value, attrs.find(({ name }) => name === 'href')!.value.replace('https://github.com', '')])
  const sha = 'e2214d51ca0123456789abcdef0123456789abcd'
  it.each<[string, string[][]]>([
    ['Fixes #12, (#13) and #14.', [['#12', '/acme/app/issues/12'], ['#13', '/acme/app/issues/13'], ['#14', '/acme/app/issues/14']]],
    ['See other/lib.js#3', [['other/lib.js#3', '/other/lib.js/issues/3']]],
    ['Thanks @grace-h, @ada', [['@grace-h', '/grace-h'], ['@ada', '/ada']]],
    [`In e2214d5 and ${sha}, other/lib@${sha}`, [['e2214d5', '/acme/app/commit/e2214d5'], ['e2214d5', `/acme/app/commit/${sha}`], ['other/lib@e2214d5', `/other/lib/commit/${sha}`]]],
    ['<b>#5</b> in **@ada**', [['#5', '/acme/app/issues/5'], ['@ada', '/ada']]],
    ['https://github.com/acme/app/pull/12', [['#12', '/acme/app/pull/12']]],
    ['https://github.com/Other/Lib/issues/12#issuecomment-9', [['Other/Lib#12 (comment)', '/Other/Lib/issues/12#issuecomment-9']]],
    [`https://github.com/acme/app/commit/${sha}`, [['e2214d5', `/acme/app/commit/${sha}`]]],
    ['https://github.com/acme/app/pull/12/files', [['https://github.com/acme/app/pull/12/files', '/acme/app/pull/12/files']]],
    ['[the #12 one](https://github.com/acme/app/pull/12)', [['the #12 one', '/acme/app/pull/12']]],
    // Not a reference: code, parts of words, paths and addresses, colours, plain words and numbers.
    ['`#12` and\n\n```\n#12 @ada e2214d5\n```', []],
    ['a#12 #012 #12a ada@example @types/node v@4 index.e2214d5a.js 40790887-169c-48e5 defaced 1234567 @app.route', []]
  ])('%s', (text, links) => {
    expect(linksOf(text)).toEqual(links)
  })
})

describe('comment text is rendered safely', () => {
  it.each<[string, string]>([
    ['a script', '<script>steal()</script>Kept'],
    ['a script split over blocks', '<script>\n\nsteal()\n\n</script>\n\nKept'],
    ['event handlers', '<b onclick="steal()">Kept</b><img src=x onerror=steal()><details ontoggle=steal() open><summary>a</summary></details><video onloadstart=steal()></video>'],
    ['frames and plugins', '<iframe src="https://evil.test"></iframe><object data="https://evil.test/a.swf"></object><embed src="https://evil.test/a">Kept'],
    ['a form', '<form action="https://evil.test"><input name="password" type="password" value="x"><input type="image" src="https://evil.test/a.png"><button formaction="https://evil.test">Kept</button></form>'],
    ['styles', '<style>*{background:url(https://evil.test/a)}</style><div style="position:fixed;background:url(https://evil.test/b)">Kept</div><link rel="stylesheet" href="https://evil.test/a.css">'],
    ['page settings', '<base href="https://evil.test/"><meta http-equiv="refresh" content="0;url=https://evil.test">Kept'],
    ['drawings', '<svg onload=steal()><script>steal()</script><image href="https://evil.test/a.png"/></svg><math><mtext><img src=x onerror=steal()></mtext></math>Kept'],
    ['a tag that reopens as another', '<noscript><p title="</noscript><img src=x onerror=steal()>">x</p></noscript><svg></p><style><a id="</style><img src=1 onerror=steal()>">Kept'],
    ['scripts in links', '<a href="java&#x09;script:steal()">a</a><a href=" JAVASCRIPT:steal()">b</a><a href="vbscript:steal()">c</a><a href="data:text/html,<script>steal()</script>" ping="https://evil.test">Kept</a>'],
    ['pictures from elsewhere', '<img src="https://evil.test/a.png" srcset="https://evil.test/b.png 2x"><img src="//evil.test/a.png"><picture><source srcset="https://evil.test/c.png" media="(prefers-color-scheme: dark)"><img src="https://evil.test/d.png"></picture>Kept'],
    ['videos from elsewhere', '<video src="https://evil.test/a.mp4" poster="https://evil.test/a.png" autoplay></video><video><source src="https://evil.test/b.mp4"><track src="https://evil.test/c.vtt"></video><audio src="https://evil.test/a.mp3"></audio>Kept'],
    ['the names of the app', '<div id="root" name="root" class="modal-overlay" data-note="note" data-attached="1" role="dialog" tabindex="0" contenteditable>Kept</div><a data-attached="1" class="btn" href="https://evil.test">x</a>']
  ])('draws nothing dangerous from %s', (_name, text) => {
    const html = renderToStaticMarkup(createElement(PullRequestMarkdown, { text }))
    const drawn = elementsOf(html)
    const own = new Set(['class', 'style', 'target', 'rel', 'title', 'type', 'disabled', 'checked', 'open', 'align', 'alt', 'width', 'height', 'loading', 'decoding', 'referrerpolicy'])
    for (const { tagName, attrs } of drawn) {
      expect(['div', 'p', 'span', 'b', 'a', 'details', 'summary', 'input']).toContain(tagName)
      for (const { name, value } of attrs) {
        if (name === 'href') expect(value).toMatch(/^https:\/\//)
        else expect(own).toContain(name)
        if (name === 'class') expect(value).toMatch(/^pr-panel-/)
        if (name === 'type') expect(value).toBe('checkbox')
        expect(name).not.toBe('style')
      }
    }
    expect(html).toContain('Kept')
    expect(html).not.toContain('steal()')
  })

  it('stays small for HTML made to grow, and shallow for parts nested in each other', () => {
    const growing = Array.from({ length: 300 }, (_, index) => `<b x${index}>`).join('') + '<p>x'.repeat(300)
    // Each of the 300 paragraphs would hold all 300 tags.
    expect(elementsOf(renderToStaticMarkup(createElement(PullRequestMarkdown, { text: growing }))).length).toBeLessThan(2_000)
    const nested = renderToStaticMarkup(createElement(PullRequestMarkdown, { text: `${'<div>'.repeat(400)}Kept #12` }))
    expect(count(nested, '<div>')).toBeLessThan(110)
    expect(nested).toContain('Kept #12')
  })

  it('keeps the HTML the host keeps: folded parts, keys, small letters, centred parts, breaks and tables', () => {
    const html = renderToStaticMarkup(createElement(PullRequestMarkdown, {
      text: [
        '<details><summary>Logs</summary>\n\n- [x] **done**\n\n</details>',
        'Press <kbd>Ctrl</kbd>, H<sub>2</sub>O, x<sup>2</sup>, a<br>b',
        '<div align="center">middle</div>',
        '<table><tr><th align="right">n</th></tr><tr><td colspan="2">wide</td></tr></table>'
      ].join('\n\n')
    }))
    expect(html).toMatch(/<details><summary>Logs<\/summary>\s*<ul class="contains-task-list">\s*<li class="task-list-item"><input type="checkbox" disabled="" checked=""\/> <strong>done<\/strong><\/li>\s*<\/ul>\s*<\/details>/)
    expect(html).toContain('Press <kbd>Ctrl</kbd>, H<sub>2</sub>O, x<sup>2</sup>, a<br/>b')
    expect(html).toContain('<div align="center">middle</div>')
    expect(html).toMatch(/<div class="pr-panel-table"><table>.*<th style="text-align:right">n<\/th>.*<td colSpan="2">wide<\/td>/s)
  })

  it.each([
    ['The wait is $t = n$.', '$t = n$'],
    ['<details><summary>a.ts $\\color{green}{+1}$</summary></details>', '$\\color{green}{+1}$'],
    // On the host a backslash only escapes the bracket.
    ['\\[[notes](https://example.test/n)\\] cost $5 or $6', null]
  ])('finds the formula in %j', (text, tex) => {
    const formulas = elementsOf(renderToStaticMarkup(createElement(PullRequestMarkdown, { text }))).filter(({ attrs }) => attrs.some(({ value }) => value === 'an-math-source'))
    expect(formulas.map(({ childNodes }) => (childNodes[0] as DefaultTreeAdapterTypes.TextNode).value)).toEqual(tex ? [tex] : [])
  })

  it.each([
    ['> [!NOTE]\n> Read this.', 'note', 'Note'],
    ['> [!tip]\n>\n> Read this.', 'tip', 'Tip'],
    ['> [!WARNING]  \n> Read this.', 'warning', 'Warning']
  ])('draws %j as a %s', (text, kind, title) => {
    const html = renderToStaticMarkup(createElement(PullRequestMarkdown, { text }))
    expect(html).toMatch(new RegExp(`data-kind="${kind}" role="note" aria-label="${title}">.*${title}</p>\\s*<p>\\s*Read this.</p>`, 's'))
    expect(html).not.toMatch(/\[!|blockquote/)
  })

  it.each(['> [!NOTE] in one line', '> Read [!NOTE]', '> [!OTHER]\n> x'])('leaves %j a quote', (text) => {
    expect(renderToStaticMarkup(createElement(PullRequestMarkdown, { text }))).toMatch(/^<div class="pr-panel-markdown"><blockquote>/)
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
    expect(inlineMediaUrl(url) !== null).toBe(inline)
  })

  const id = '40790887-169c-48e5-9c76-7d3412e7c23b'
  const attached = `https://github.com/user-attachments/assets/${id}`
  const signed = (type: string, query = 'jwt=x') => `https://private-user-images.githubusercontent.com/5/74-${id}.${type}?${query}`

  it.each<[string, string, Record<string, string>, string | null]>([
    ['an attachment, from its signed address', attached, { [attached]: signed('png') }, signed('png')],
    ['one written the old way', `https://github.com/acme/app/assets/12/${id}`, { [attached]: signed('png') }, signed('png')],
    ['one pasted with a signed address that ended', signed('png', 'jwt=old'), { [attached]: signed('png') }, signed('png')],
    ['one with no signed address', attached, {}, attached],
    ['one whose copy is somewhere else', attached, { [attached]: `https://evil.test/74-${id}.png` }, attached],
    ['an outside image said to be signed', 'https://evil.test/a.png', { 'https://evil.test/a.png': signed('png') }, null]
  ])('loads %s', (_name, address, copies, from) => {
    expect(inlineMediaUrl(address, copies)).toBe(from)
  })

  it('knows when a signed address has ended', () => {
    const until = (exp: unknown) => signed('png', `jwt=a.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.b`)
    expect([until(1000), until(1001), until('soon'), signed('png'), attached].map((address) => signedAddressEnded(address, 1_000_000)))
      .toEqual([true, false, true, true, false])
  })

  const draw = (text: string, copies?: Record<string, string>) =>
    renderToStaticMarkup(createElement(RemarkMediaProvider, { copies, refreshing: false, onRefresh: () => undefined, children: createElement(PullRequestMarkdown, { text }) }))

  it('plays a video attached on its own or as a tag, without reading more than its length first', () => {
    const copies = { [attached]: signed('mp4') }
    for (const text of [attached, `<video src="${attached}" autoplay></video>`, `<video><source src="${attached}"></video>`]) {
      expect(draw(text, copies)).toMatch(/<video src="https:\/\/private-user-images[^"]+\.mp4\?jwt=x" controls="" playsInline="" preload="metadata" aria-label="Video"><\/video>/)
      expect(draw(text, copies)).not.toMatch(/autoplay/i)
    }
    // Any other attachment, and a link with words of its own, stay links to the lasting address.
    for (const [text, kept] of [[attached, { [attached]: signed('png') }], [attached, {}], [`[the video](${attached})`, copies]] as const) {
      expect(draw(text, kept)).toContain(`<a href="${attached}"`)
      expect(draw(text, kept)).not.toMatch(/<video|jwt/)
    }
    expect(draw('<video src="https://example.test/a.mp4"></video>')).toContain('Video · External video not loaded · <a href="https://example.test/a.mp4"')
  })

  it('draws the source of a picture made for the look of the app, else its image', () => {
    const picture = (dark: string) => `<picture><source media="(prefers-color-scheme: dark)" srcset="${dark} 1x"><source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/o/r/light.png"><img alt="logo" src="https://raw.githubusercontent.com/o/r/image.png"></picture>`
    // Drawn without a document, the app is dark.
    expect(draw(picture('https://raw.githubusercontent.com/o/r/dark.png'))).toContain('src="https://raw.githubusercontent.com/o/r/dark.png"')
    expect(draw(picture('https://example.test/dark.png'))).toContain('src="https://raw.githubusercontent.com/o/r/image.png"')
  })

  it('reads only the image URL, its size and alt text from pasted HTML', () => {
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
    expect(html).toContain('style="width:300px"')
    expect(html).not.toMatch(/srcset=|onerror=|javascript:|hidden\.png|comment\.png/i)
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
