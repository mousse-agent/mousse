import { expect, it, vi } from 'vitest'
import { pageMenuTemplate, type PageMenuActions } from '../src/main/browser/pageMenu'

const row = (name: string) => (...args: unknown[]) => () => { ran.push([name, ...args]) }
const ran: unknown[][] = []
const act = {
  openTab: row('openTab'), openExternal: row('openExternal'), copyText: row('copyText'), copyImage: vi.fn(), saveImage: row('saveImage'),
  edit: row('edit'), replaceWord: row('replaceWord'), history: row('history'), addText: row('addText'),
  addElement: vi.fn(), pickElement: vi.fn(), addPage: vi.fn(), copyPage: vi.fn(), inspect: vi.fn()
} as unknown as PageMenuActions

const params = {
  linkURL: '', mediaType: 'none', hasImageContents: false, srcURL: '', selectionText: '', isEditable: false, misspelledWord: '',
  dictionarySuggestions: [], editFlags: { canUndo: true, canRedo: false, canCut: true, canCopy: true, canPaste: true, canSelectAll: true }
} as unknown as Parameters<typeof pageMenuTemplate>[0]
const tab = { url: 'https://example.com/a', canGoBack: true, canGoForward: false }
const build = (over: Partial<typeof params>, at = tab) => pageMenuTemplate({ ...params, ...over }, at, act)
const labels = (over: Partial<typeof params>, at = tab) => build(over, at).filter((item) => item.type !== 'separator').map((item) => item.label)
const CHAT = ['Add this element to chat', 'Pick an element for chat…', 'Add page screenshot to chat', 'Copy page screenshot', 'Inspect']

it.each([
  ['the page', {}, ['Back', 'Forward', 'Reload', 'Copy page address', 'Open page in default browser', ...CHAT]],
  ['a link', { linkURL: 'https://example.com/b' }, ['Open link in new tab', 'Open link in default browser', 'Copy link address', ...CHAT]],
  // Only web addresses open; another one can still be copied.
  ['a link to something else', { linkURL: 'javascript:alert(1)' }, ['Copy link address', ...CHAT]],
  ['a picture', { mediaType: 'image', hasImageContents: true, srcURL: 'https://example.com/a.png' }, ['Open image in new tab', 'Copy image', 'Copy image address', 'Save image', ...CHAT]],
  ['selected text', { selectionText: ' fish & chips ' }, ['Copy', 'Search Google for “fish && chips”', 'Add selection to chat', ...CHAT]],
  ['a field with a misspelled word', { isEditable: true, misspelledWord: 'teh', dictionarySuggestions: ['the', 'ten'] },
    ['the', 'ten', 'Undo', 'Redo', 'Cut', 'Copy', 'Paste', 'Paste as plain text', 'Select all', ...CHAT]]
] as const)('offers what fits %s', (_what, over, expected) => {
  expect(labels(over as never)).toEqual(expected)
})

it('offers nothing to capture on an empty tab', () => {
  expect(labels({}, { url: '', canGoBack: false, canGoForward: false })).toEqual(['Back', 'Forward', 'Reload'])
})

it('searches and quotes the whole selection', () => {
  ran.length = 0
  const items = build({ selectionText: 'a & b\nc' })
  for (const label of ['Search Google for “a && b c”', 'Add selection to chat']) (items.find((item) => item.label === label)!.click as () => void)()
  expect(ran).toEqual([
    ['openTab', 'https://www.google.com/search?q=a+%26+b+c', false],
    ['addText', 'From https://example.com/a:\n> a & b\n> c']
  ])
})
