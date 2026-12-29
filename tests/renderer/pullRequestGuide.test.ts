// @vitest-environment jsdom
/** The guide's page, mounted: nothing is written until it is asked for, a cancelled one never appears, and its ticks are Files' own. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PullRequestGuide } from '../../src/shared/pullRequestGuide'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const HEAD = 'a'.repeat(40)
const NEWER = 'b'.repeat(40)
const page = { host: 'github.com', nameWithOwner: 'acme/app', number: 7 }
const guideOf = (patch: Partial<PullRequestGuide> = {}): PullRequestGuide => ({
  headSha: HEAD,
  steps: [
    { title: 'How `rows` are stored', text: 'See <a href="https://evil.example">this</a> https://evil.example', look: 'a lost row', files: ['src/a.ts', 'src/b.ts'], code: [{ path: 'src/a.ts', oldStart: 9, newStart: 9, lines: ['-was', '+is'] }] },
    { title: 'The page', text: '', look: null, files: ['src/c.ts'], code: [] }
  ],
  others: ['src/d.ts'], notRead: ['package-lock.json'], ...patch
})
const files = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'package-lock.json'].map((path) => ({ path, status: 'modified', additions: 1, deletions: 1, version: `v-${path}` }))
const api = { guide: vi.fn(), cancelGuide: vi.fn(async () => undefined), files: vi.fn(async () => ({ headSha: HEAD, files, truncated: false })), commits: vi.fn(async () => ({ commits: [{ sha: NEWER }, { sha: HEAD }], total: 2, before: null })) }
const onOpen = vi.fn()
let host: HTMLDivElement
let root: Root
let modules: { View: typeof import('../../src/renderer/components/pullRequestFiles/PullRequestGuideView'); changes: typeof import('../../src/renderer/stores/changesStore'); model: typeof import('../../src/renderer/components/pullRequestFiles/filesModel') }

/** The window after the app was closed and opened: only what was stored is there. */
async function open(target: object = page, headSha = HEAD) {
  if (root) await act(async () => root.unmount())
  vi.resetModules()
  modules = {
    View: await import('../../src/renderer/components/pullRequestFiles/PullRequestGuideView'),
    changes: await import('../../src/renderer/stores/changesStore'),
    model: await import('../../src/renderer/components/pullRequestFiles/filesModel')
  }
  root = createRoot(host)
  await act(async () => root.render(createElement(modules.View.PullRequestGuideView, { target: target as never, headSha, fileCount: 5, onOpen })))
}
const button = (name: string) => [...host.querySelectorAll('button')].find((each) => each.textContent === name || each.getAttribute('aria-label') === name)
const press = (name: string) => act(async () => button(name)!.click())
const circles = () => [...host.querySelectorAll('.pr-guide-circle')].map((each) => each.getAttribute('aria-pressed') === 'true')

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }))
  ;(window as unknown as { mousse: unknown }).mousse = { pullRequests: api }
  host = document.body.appendChild(document.createElement('div'))
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

it('is written once someone asks, shown as plain words, and there after a restart', async () => {
  api.guide.mockResolvedValue(guideOf())
  await open()
  expect(api.guide).not.toHaveBeenCalled()
  await press('Write a guide')
  expect(api.guide.mock.calls).toEqual([[page, { id: expect.any(String), headSha: HEAD }]])
  await open()
  expect(api.guide).toHaveBeenCalledTimes(1)
  expect(host.textContent).toContain('2 steps through 3 of 5 files. Written by an agent from the diff, so check it against the code.')
  // What a model wrote is never a link, whatever reached the window.
  expect(host.textContent).toContain('See <a href="https://evil.example">this</a> https://evil.example')
  expect(host.querySelector('a, img')).toBeNull()
  expect(host.querySelector('h3 code')?.textContent).toBe('rows')
})

it('says why one was not written and keeps the button, and shows nothing of one that was cancelled', async () => {
  await open()
  api.guide.mockRejectedValueOnce(Object.assign(new Error('Choose a model for thread titles first.'), { code: 'pull_request_guide_no_model' }))
  await press('Write a guide')
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('Choose a model for thread titles first.Open settings')
  expect(button('Open settings')).toBeDefined()
  let answer: (guide: PullRequestGuide) => void = () => undefined
  api.guide.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
  await press('Write a guide')
  expect(host.querySelector('[role="alert"]')).toBeNull()
  await press('Cancel')
  expect(api.cancelGuide).toHaveBeenCalledWith((api.guide.mock.calls[1] as [unknown, { id: string }])[1].id)
  await act(async () => answer(guideOf()))
  expect([host.querySelector('.pr-guide-steps'), button('Write a guide') !== undefined]).toEqual([null, true])
})

it('ticks a step with the marks of Files, both ways, and goes on to the next', async () => {
  api.guide.mockResolvedValue(guideOf())
  await open()
  await press('Write a guide')
  const key = (path: string) => modules.model.pullRequestViewedKey(page, null, path)
  const { useChangesStore } = modules.changes
  const isOpen = () => [...host.querySelectorAll('.pr-guide-toggle')].map((each) => each.getAttribute('aria-expanded'))
  expect([circles(), isOpen()]).toEqual([[false, false], ['true', 'false']])
  await press('Step 1: mark 2 files as viewed')
  expect([circles(), isOpen()]).toEqual([[true, false], ['false', 'true']])
  expect(useChangesStore.getState().viewed).toEqual({ [key('src/a.ts')]: 'v-src/a.ts', [key('src/b.ts')]: 'v-src/b.ts' })
  // The other way: a file marked in Files, and one that changed after it was viewed.
  await act(async () => useChangesStore.getState().markViewed(key('src/c.ts'), 'v-src/c.ts'))
  expect(circles()).toEqual([true, true])
  await act(async () => useChangesStore.getState().markViewed(key('src/b.ts'), 'older'))
  expect(circles()).toEqual([false, true])
  await press('Step 2: viewed')
  expect(circles()).toEqual([false, false])
})

it('opens a file at the line it shows, only by the file once the guide is old, and then offers a new one', async () => {
  api.guide.mockResolvedValue(guideOf())
  await open()
  await press('Write a guide')
  await press('a.ts:9')
  expect(onOpen).toHaveBeenLastCalledWith('src/a.ts', { side: 'additions', line: 9 })
  await press('Not in the guide2 files, 1 of them not read')
  await press('package-lock.json')
  expect(onOpen).toHaveBeenLastCalledWith('package-lock.json', null)
  api.files.mockResolvedValue({ headSha: NEWER, files, truncated: false })
  await open(page, NEWER)
  expect(host.textContent).toContain('1 commit came after this guide.')
  await press('a.ts:9')
  expect(onOpen).toHaveBeenLastCalledWith('src/a.ts', null)
  await press('Write again')
  expect(api.guide).toHaveBeenLastCalledWith(page, { id: expect.any(String), headSha: NEWER })
})

it('is not written for a page another computer reads', async () => {
  await open({ ...page, threadId: 'other:thread' })
  expect(button('Write a guide')).toBeUndefined()
  expect(host.textContent).toContain('This page is read by another computer.')
})
