// @vitest-environment jsdom
/**
 * One press of the button beside a line writes on the line that was pressed, also when a push reaches the page while the
 * button is down: the list of files is read first and the lines of the file after it. The diff itself is stood in for,
 * since jsdom has no layout; what it is given and what it tells are the real library's.
 */
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { FileDiffMetadata, FileDiffOptions } from '@pierre/diffs'
import type { DiffPart } from '../../src/shared/pullRequestFiles'

let shown: { fileDiff: FileDiffMetadata; options: FileDiffOptions<unknown> }
vi.mock('@pierre/diffs/react', async (original) => ({
  ...(await original<object>()),
  FileDiff: (props: typeof shown) => { shown = props; return null }
}))

const { PullRequestFileDiff } = await import('../../src/renderer/components/pullRequestFiles/PullRequestFileDiff')
const { RemarkToolsContext } = await import('../../src/renderer/components/PullRequestRemarks')
const { pageDraft } = await import('../../src/renderer/stores/pullRequestDrafts')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const lines = Array.from({ length: 40 }, (_, at) => `line ${at + 1}`)
const changed = lines.with(19, 'new 20')
/** The file at a commit: its text, and the parts of it that the host's diff shows. */
const commits: Record<string, { text: string[]; parts: DiffPart[] }> = {
  before: { text: changed, parts: [[17, 7, 17, 7]] },
  pushed: { text: [...Array.from({ length: 12 }, (_, at) => `first ${at + 1}`), ...changed], parts: [[1, 3, 1, 15], [17, 7, 29, 7]] }
}

it.each([
  ['before the press ends', ['list', 'lines', 'release']],
  ['with its lines still on their way', ['list', 'release', 'lines']],
  ['with its list there before the press', ['list', 'press', 'lines', 'release']]
])('a press writes on its line when a push arrives %s', async (name, order) => {
  const root = createRoot(document.createElement('div'))
  let answer: () => void = () => undefined
  const draw = (commit: string) => act(async () => root.render(createElement(RemarkToolsContext.Provider, { value: { draft: name, actions: {} } as never }, createElement(PullRequestFileDiff, {
    file: { path: 'a.ts', status: 'modified', additions: 1, deletions: 1, version: commit, parts: commits[commit].parts } as never,
    read: () => new Promise((done) => {
      answer = () => done({ original: { content: lines.join('\n') }, modified: { content: commits[commit].text.join('\n') }, head: commit, parts: commits[commit].parts } as never)
    }),
    version: commit, ofCommit: false, split: false, wrap: false, ignoreWhitespace: false, threads: [], now: 0, focusedHunk: null, goTo: null, position: null, keys: null,
    onRetry: () => undefined, onHunks: () => undefined, onWent: () => undefined, onPosition: () => undefined
  }))))
  const line = { start: 20, end: 20, side: 'additions' as const }
  const steps: Record<string, () => Promise<void>> = {
    list: () => draw('pushed'),
    lines: () => act(async () => answer()),
    press: () => act(async () => shown.options.onLineSelectionStart?.(line)),
    release: () => act(async () => {
      // The button stays down on the same spot, where the diff then finds whatever line it drew there.
      const there = shown.fileDiff.additionLines.length > 40 ? { ...line, end: 8 } : line
      shown.options.onGutterUtilityClick?.(there)
      shown.options.onLineSelectionEnd?.(there)
      window.dispatchEvent(new Event('pointerup'))
    })
  }
  await draw('before')
  await steps.lines()
  for (const step of order.includes('press') ? order : ['press', ...order]) await steps[step]()

  expect(pageDraft(name).lines).toMatchObject([{ line: 20, side: 'RIGHT', head: 'before', open: true, anchor: { lines: ['new 20'] } }])
  expect(pageDraft(name).lines[0].startLine).toBeUndefined()
  // Once the press is over, the file is shown as it is now.
  expect(shown.fileDiff.additionLines).toHaveLength(52)
  await act(async () => root.unmount())
})
