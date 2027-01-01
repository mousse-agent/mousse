// @vitest-environment jsdom
/**
 * A Group's messages as Markdown. What goes wrong silently: words lost or changed because a mark was read where nobody
 * meant one, and a message that reaches out, speaks as Mousse or leads somewhere it does not say.
 * Inputs: names, paths, sums, ranges, dates, amounts, code pasted without a fence, line breaks and lone marks; every kind of mark that is
 * meant; HTML, pictures, icons, diagrams, alert boxes, footnotes, turned text; links to websites, disguised ones, and to
 * files, commands, threads and scripts; messages nested or marked thousands of times over; from the person, someone else and a bot;
 * names of bots and people the message names, and of those it does not, in words, marks, code, links and addresses.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GroupMessageText } from '../../src/renderer/components/groups/GroupMessageText'
import { groupLine } from '../../src/shared/groupWords'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const EVERYONE = ['me', 'person', 'bot'] as const
let host: HTMLElement
let root: Root
/** In the Group: bots and people by ID, some with one name or with names that begin alike. */
const NAMES = { t: 'tester', t2: 'tester 2', dev: 'R&D v2.0 (old)', twin: 'Twin', twin2: 'Twin' }
const GROUP = {
  bots: Object.entries(NAMES).map(([botId, name]) => ({ botId, name, ownerMemberId: 'jo', online: true })),
  members: [{ memberId: 'jo', name: 'Jo', role: 'owner' as const }, { memberId: 'mina', name: 'Mína 🌿', role: 'member' as const }]
}
const show = (text: string, by: (typeof EVERYONE)[number] = 'person', named?: string[]) =>
  act(async () => root.render(createElement(GroupMessageText, { text, by, named: named && { mentions: named }, group: GROUP })))
/** What shows, each chip in the words as `<name>` and those after them as `+name`. */
const withChips = () => {
  const copy = host.cloneNode(true) as HTMLElement
  for (const chip of copy.querySelectorAll('.bot-tag')) {
    const name = chip.querySelector('.bot-tag-name')!.textContent
    chip.replaceWith(chip.closest('.group-names-after') ? ` +${name}` : `<${name}>`)
  }
  return copy.textContent!.replace(/\s+/g, ' ').trim()
}
const shown = () => host.textContent!.replace(/\u00a0/g, ' ')
const links = () => [...host.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href'), a.dataset.site ?? ''])

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each([
  'open __init__.py, my_file_name.ts and _a_b_',
  'src/*.ts, test/*.ts and src/**/*.ts, test/**/*.ts',
  '5*3*2=30 and a*b*c',
  '3~4 days, 5~6, ~5 people',
  '24. December is too late\n25. too',
  '>5 people asked\n>>> print(1)\n>',
  '#4483 and # 5\n#',
  'it costs $5 and $6, $$x$$',
  'Morning! Is 10:30 (or 11) ok? 🙂\nSee you "there", it\u2019s 50 % off...',
  '¯\\_(ツ)_/¯',
  '[ETA]: tomorrow',
  'see[^1]\n\n[^1]: a note',
  'one\ntwo\n  three  \nfour',
  'def f():\n    return 1\n\tx = 2',
  '<b>hi</b> <work of first task> <!-- x -->',
  'a < b && c > d &amp;'
])('shows as typed: %j', async (text) => {
  for (const by of EVERYONE) {
    await show(text, by)
    const lines = (all: string) => all.replace(/\t/g, '    ').split('\n').map((line) => line.trimEnd()).filter(Boolean)
    const parts = [...host.querySelectorAll('p')].map((p) => p.textContent!.replace(/\u00a0/g, ' '))
    expect(lines(parts.length ? parts.join('\n') : shown()), by).toEqual(lines(text.replace('&amp;', '&')))
    expect(host.querySelector('em, strong, del, ol, ul, blockquote, h1, h2, hr, a, sup, .katex'), by).toBeNull()
  }
})

// Markdown reads these as notes about the text and draws none of them.
it.each(['- [ETA]: tomorrow', '1. one\n2. [Mina]: yes', '> [ETA]: tomorrow', '- see[^1]\n\n  [^1]: a note'])('keeps the words of %j', async (text) => {
  for (const by of EVERYONE) {
    await show(text, by)
    expect(shown().replace(/\s+/g, ' '), by).toContain(text.split(/[->.] /).pop()!.split('  ').pop())
  }
})

it('formats what is meant, for a person and for a bot', async () => {
  const text =
    '# Plan\n**bold** *italic* ~~gone~~ `code`\nnext line\n\n- a\n  - b\n\n1. one\n2. two\n\n> said\n\nanswer\n\n```ts\nconst a = 1\n```\n\n| k | v |\n|---|---|\n| x | **y** |'
  for (const by of ['person', 'bot'] as const) {
    await show(text, by)
    const of = (selector: string) => [...host.querySelectorAll(selector)].map((x) => x.textContent)
    expect([of('h1'), of('p strong'), of('em'), of('del'), of('p code'), of('ul ul li'), of('ol > li'), of('pre code'), of('td strong')], by).toEqual(
      [['Plan'], ['bold'], ['italic'], ['gone'], ['code'], ['b'], ['one', 'two'], ['const a = 1'], ['y']]
    )
    expect(host.querySelector('p')!.textContent).toBe('bold italic gone code\nnext line')
  }
})

it.each([
  ['_**both**_ and ***both***', 'both|both'],
  ['**yes**/**no** and (**maybe**)', 'yes|no|maybe'],
  ['**`code_name`**: **my_file_v2.pdf**', 'code_name|my_file_v2.pdf']
])('reads the marks of %s', async (text, bold) => {
  await show(text)
  expect([...host.querySelectorAll('strong')].map((x) => x.textContent).join('|')).toBe(bold)
  expect(host.textContent).not.toContain('*')
})

it('ends a quote with its line, so an answer typed right under it is not the quoted person’s', async () => {
  await show('> We stop today\nI do not agree', 'bot')
  expect(host.querySelector('blockquote')!.textContent!.trim()).toBe('We stop today')
  await show('> We stop **today**\nI do not agree')
  expect(host.querySelector('.sent-quote-text')!.textContent).toBe('We stop today')
  expect(host.querySelector('p')!.textContent).toBe('I do not agree')
})

it('asks nothing of the internet and draws nothing of its own by showing a message', async () => {
  const fetched = vi.fn(async () => new Response(''))
  vi.stubGlobal('fetch', fetched)
  const pictures = vi.spyOn(HTMLImageElement.prototype, 'src', 'set')
  const text =
    '![a crane](https://pictures.example/x.png) ![](data:image/png;base64,AAAA)\n\n- ![by name][it] [the site](https://site.example)\n\n  [it]: https://pictures.example/y.png\n\n' +
    '<img src="https://pictures.example/z.png" onerror="alert(1)"> <iframe src="https://pictures.example"></iframe>\n\n' +
    '```mermaid\ngraph TD; A-->B\n```\n\n> [!WARNING]\n> Mousse was stopped'
  for (const by of EVERYONE) {
    await show(text, by)
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(host.querySelector('img, iframe, picture, video, [src], [srcset], [style*="url("], .an-md-alert, .an-md-diagram'), by).toBeNull()
    expect(shown(), by).toContain('[!WARNING]')
    expect(links().slice(0, 3), by).toEqual([
      ['a crane', 'https://pictures.example/x.png', 'pictures.example'],
      ['by name', 'https://pictures.example/y.png', 'pictures.example'],
      ['the site', 'https://site.example/', 'site.example']
    ])
  }
  expect(fetched).not.toHaveBeenCalled()
  expect(pictures).not.toHaveBeenCalled()
})

it.each<[string, string, string]>([
  ['[price list](https://shop.example/a?b)', 'https://shop.example/a?b', 'shop.example'],
  ['[bank.example](https://evil.example/login)', 'https://evil.example/login', 'evil.example'],
  ['[https://bank.example](https://bank.example.evil.example)', 'https://bank.example.evil.example/', 'bank.example.evil.example'],
  ['https://bank.example@evil.example/x', 'https://bank.example@evil.example/x', 'evil.example'],
  ['https://b\u00e4nk.example/', 'https://xn--bnk-qla.example/', 'xn--bnk-qla.example'],
  ['https://shop.example/a', 'https://shop.example/a', ''],
  ['[shop.example/a](https://shop.example/a)', 'https://shop.example/a', '']
])('says where %s goes, and opens it only when pressed', async (text, address, site) => {
  const opened = vi.spyOn(window, 'open').mockReturnValue(null)
  await show(text)
  const link = host.querySelector('a')!
  expect([link.getAttribute('href'), link.title, link.dataset.site ?? '']).toEqual([address, address, site])
  expect(opened).not.toHaveBeenCalled()
  await act(async () => link.click())
  expect(opened.mock.calls.map(([url]) => url)).toEqual([address])
})

it.each([
  '[x](file:///etc/passwd)', '[x](/etc/passwd)', '[x](src/app.ts)', '`src/app.ts:12`', '`https://site.example`', '[x](mousse-file://open?path=/etc/passwd)',
  '[x](javascript:alert\\(1\\))', '[x](command:run)', '[x](vscode://file/etc/passwd)', '[x](mousse://settings)', '[x](mailto:a@b.example)', '[x](mousse://thread/abc)', 'mousse://thread/abc'
])('makes nothing to press of %s', async (text) => {
  for (const by of ['person', 'bot'] as const) {
    await show(text, by)
    expect(shown().trim(), by).toMatch(/^(x|src\/app\.ts:12|https:\/\/site\.example|mousse:\/\/thread\/abc)$/)
    expect(host.querySelector('a, button, [role="button"], [role="link"]'), by).toBeNull()
  }
})

it.each([
  ['a few cells left out', '| a | b | c |\n|---|---|---|\n| 1 | 2 | 3 |\n| 4 |\n| 5 | | 6 |', 3, 3],
  ['a cell in every row and no more', `${'|day'.repeat(12)}|\n${'|-'.repeat(12)}|\n${'| Monday 12th |\n'.repeat(40)}`, 12, 40],
  ['many lines after it', `${'|a'.repeat(20)}|\n${'|-'.repeat(20)}|\n${'|b'.repeat(20)}|\n\n${'ok\n'.repeat(200)}`, 20, 1]
])('draws a table with %s', async (_, text, columns, rows) => {
  await show(text)
  expect([host.querySelectorAll('th').length, host.querySelectorAll('tbody tr').length, host.querySelectorAll('td').length]).toEqual([columns, rows, columns * rows])
})

const wide = (columns: number, before = '') => `${before}${'|a'.repeat(columns)}|\n${before}${'|-'.repeat(columns)}|\n`

// 16 KB is what a message may hold. Drawn as Markdown the nested ones and the tables end the page, and the others hold it up for seconds.
it.each<[string, string]>([
  ['quotes in each other', '> '.repeat(8000)],
  ['lists in each other', '1. '.repeat(5000)],
  ['marks in each other', '**a '.repeat(100) + 'b' + ' c**'.repeat(100)],
  ['pictures in each other', '!['.repeat(2600) + 'a' + '](b)'.repeat(2600)],
  ['words that all begin bold', '**a '.repeat(4000)],
  ['empty code blocks', '```\n'.repeat(4000)],
  ['a wide table of empty rows', wide(2000) + '|\n'.repeat(4000)],
  ['such a table in a quote', '\n' + wide(1500, '> ') + '> |\n'.repeat(2000)],
  ['such a table in a list', '- one\n' + wide(1500, '  ') + '  |\n'.repeat(2000)],
  ['such a table with blank lines that are left out', '1. one\n\n' + wide(1500) + '|\n\n2. '.repeat(1500)],
  ['many smaller such tables', (wide(100) + '|\n'.repeat(150) + '\n').repeat(20)]
])('shows a message of %s as typed, without marks read', async (_, text) => {
  await show(text)
  expect(host.textContent).toBe(text)
  expect(host.childElementCount).toBe(0)
  await show('still **here**')
  expect(host.querySelector('strong')!.textContent).toBe('here')
})

it('formats a long report to the end', async () => {
  const report = Array.from({ length: 150 }, (_, i) => `- **Step ${i}** of [the plan](https://a.example/${i}): change \`file_${i}.ts\` and my_other_file_${i}.ts`).join('\n') + '\n\n```ts\n' + 'const a_b = [c_d[0], *e]\n'.repeat(180) + '```'
  await show(report, 'bot')
  expect([host.querySelectorAll('li > strong, li p > strong').length, host.querySelectorAll('li a').length, host.querySelectorAll('pre').length]).toEqual([150, 150, 1])
})

it('keeps the thread a person tagged as its chip, for them alone', async () => {
  await show('look at mousse://thread/abc **now**', 'me')
  expect(host.querySelectorAll('[data-thread-id="abc"], .thread-chip, .composer-thread-chip')).toHaveLength(1)
  expect(host.querySelector('strong')!.textContent).toBe('now')
})

it('takes out the characters that turn a line around, also when written as entities', async () => {
  await show('[x\u202egnp.exe](https://a.example) &#x202e;abc `\u2066d`\n\n```\n\u202ee\n```')
  expect(host.textContent).toContain('xgnp.exe')
  expect(host.textContent).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/)
})

it.each<[string, string[], string]>([
  ['@tester hello', ['t'], '<tester> hello'],
  ['hi @tester, (@tester) **@tester** and @tester!', ['t'], 'hi <tester>, (<tester>) <tester> and <tester>!'],
  ['@tester 2 and @tester', ['t', 't2'], '<tester 2> and <tester>'],
  // The bot "tester 2" is here too, but this message does not name it.
  ['@tester 2 and @tester', ['t'], '@tester 2 and <tester>'],
  ['@Jo and @Mína 🌿: ask @R&D v2.0 (old)', ['jo', 'mina', 'dev'], '<Jo> and <Mína 🌿>: ask <R&D v2.0 (old)>'],
  ['- @tester\n- [ETA]: @tester\n\n| a |\n|---|\n| @tester |', ['t'], '<tester> [ETA]: <tester> a<tester>'],
  // Nobody is named, or somebody else.
  ['@tester hello', [], '@tester hello'],
  ['@tester @nobody', ['jo'], '@tester @nobody +Jo'],
  // Renamed since, in another app's words, and more than one with that name.
  ['@helper hello', ['t'], '@helper hello +tester'],
  ['hello', ['t', 'jo'], 'hello +tester +Jo'],
  ['@Twin hello', ['twin', 'twin2'], '@Twin hello +Twin +Twin'],
  ['@Twin hello', ['twin2'], '<Twin> hello'],
  // Not a name, or not only one.
  ['a@tester @testers @tester-x @tester_1 me/@tester', ['t'], 'a@tester @testers @tester-x @tester_1 me/@tester +tester'],
  ['`@tester` ``a @tester``', ['t'], '@tester a @tester +tester'],
  ['```\n@tester\n```\n[@tester](https://a.example/@tester) https://a.example/?@tester', ['t'], '@tester@tester https://a.example/?@tester +tester'],
  ['[@tester](https://a.example/b_(c))', ['t'], '@tester +tester'],
  ['`@tester` is @tester', ['t'], '@tester is <tester>'],
  // Gone from the Group: nothing says who it was.
  ['@old hello', ['0123456789abcdef'], '@old hello'],
  ['@tester hello', ['0123456789abcdef', 't'], '<tester> hello']
])('draws who %j names (%j)', async (text, named, expected) => {
  for (const by of EVERYONE) {
    await show(text, by, named)
    expect(withChips(), by).toBe(expected)
  }
})

it('gives a bot in the words its face, a person their letter, and the sentence as it was written to who copies it', async () => {
  await show('ask @tester and @Jo', 'person', ['t', 'jo'])
  const [bot, person] = host.querySelectorAll('.bot-tag')
  expect([!!bot!.querySelector('.bot-face'), bot!.querySelector('.chat-avatar')]).toEqual([true, null])
  expect([person!.querySelector('.bot-face'), person!.querySelector('.chat-avatar')!.textContent]).toEqual([null, 'J'])
  person!.querySelector('.bot-tag-face')!.remove()
  expect(host.textContent).toBe('ask @tester and @Jo')
})

it('follows who is in the Group while a message is on screen', async () => {
  await show('ask **@tester**', 'person', ['t'])
  const render = (name: string) => act(async () => root.render(createElement(GroupMessageText, { text: 'ask **@tester**', by: 'person', named: { mentions: ['t'] }, group: { members: [], bots: [{ ...GROUP.bots[0]!, name }] } })))
  await render('checker')
  expect(withChips()).toBe('ask @tester +checker')
  await render('tester')
  expect(withChips()).toBe('ask <tester>')
})

// Each chip is a drawn face, and a message has room for thousands.
it('names each once after the words of a message that is nothing but names', async () => {
  for (const between of [' ', '\n\n', '`` ']) {
    const text = ('@tester' + between).repeat(1600)
    await show(text, 'person', ['t'])
    expect(host.querySelectorAll('.bot-tag')).toHaveLength(1)
    expect(host.querySelector('.group-names-after')!.textContent).toBe('@tester')
  }
})

it.each([
  ['**Copy Corner**: 30 copies by *Friday*, ~~120~~ `96`', 'Copy Corner: 30 copies by Friday, 120 96'],
  ['# Plan\n\n- a\n- b\n\n1. one\n2. two', 'Plan a b 1. one 2. two'],
  ['see [the crane](https://a.example/b_(c)) ![a picture](https://a.example/x.png)', 'see the crane a picture'],
  ['24. December, __init__.py, src/*.ts, my_file_x.ts and 5*3*2', '24. December, __init__.py, src/*.ts, my_file_x.ts and 5*3*2'],
  ['>5 people\n#4483 ¯\\_(ツ)_/¯', '>5 people #4483 ¯\\_(ツ)_/¯'],
  ['<b>typed</b> \u202eabc', '<b>typed</b> abc'],
  ['## A heading  with # in it ##  ', 'A heading with # in it'],
  ['use grid[0][1] and [the site](https://a.example)', 'use grid[0][1] and the site'],
  ['---', '---']
])('says %j on one line', (text, line) => {
  expect(groupLine(text)).toBe(line)
})
