// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  READ_ALOUD_HIGHLIGHT_NAME,
  findReadAloudTargets,
  findSentenceRange,
  mountReadAloudHighlight
} from '../src/renderer/readAloud/readAloudHighlight'
import { markdownFileSpeechKey } from '../src/renderer/readAloud/markdownFileSpeech'
import { useReadAloudStore } from '../src/renderer/readAloud/readAloudStore'

class FakeHighlight {
  readonly ranges: Range[]
  priority = 0
  constructor(...ranges: Range[]) {
    this.ranges = ranges
  }
}

describe('readAloudHighlight', () => {
  let highlights: Map<string, FakeHighlight>

  beforeEach(() => {
    document.body.innerHTML = ''
    highlights = new Map()
    vi.stubGlobal('Highlight', FakeHighlight)
    vi.stubGlobal('CSS', { highlights })
    useReadAloudStore.setState({
      activeKey: null,
      highlightKey: null,
      activeCue: null,
      status: 'idle'
    })
  })

  afterEach(() => {
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
  })

  it('matches sentences across inline formatting, links, tiny tables, literal markdown, collapsed whitespace, and Unicode case folding', () => {
    const rich = document.createElement('div')
    rich.innerHTML = '<p>He <strong>said</strong> <a href="https://example.com"><code>hello</code></a>   world!</p><pre>const ignored = 1</pre>'
    const richMatch = findSentenceRange([rich], 'He said hello world!')
    expect(richMatch?.range.toString().replace(/\s+/g, ' ')).toBe('He said hello world!')
    expect(findSentenceRange([rich], 'const ignored = 1')).toBeNull()

    const table = document.createElement('div')
    table.innerHTML = '<table><tbody><tr><td>Ada</td><td>42</td></tr></tbody></table>'
    const tableMatch = findSentenceRange([table], 'Ada 42')
    expect(tableMatch?.range.toString()).toBe('Ada42')

    const literal = document.createElement('div')
    literal.textContent = 'Check **bold** now.'
    const literalMatch = findSentenceRange([literal], 'Check bold now.')
    expect(literalMatch?.range.toString()).toBe('Check **bold** now.')

    const unicode = document.createElement('div')
    unicode.textContent = 'İstanbul is lively. Next line.'
    const unicodeMatch = findSentenceRange([unicode], 'İstanbul is lively.')
    expect(unicodeMatch?.range.toString()).toBe('İstanbul is lively.')

    // R6: prefer the earlier word-token match over a later exact substring match.
    const formattedFirst = document.createElement('div')
    formattedFirst.textContent = 'Check **this** now. Check this now.'
    const formattedMatch = findSentenceRange([formattedFirst], 'Check this now.')
    expect(formattedMatch?.start).toBe(0)
    expect(formattedMatch?.range.toString()).toBe('Check **this** now.')

    // R4/R12: aria-hidden status text identical to visible prose is ignored and visible paragraph matches.
    const withHidden = document.createElement('div')
    withHidden.innerHTML = '<span aria-hidden="true">All checks passed.</span><p>All checks passed.</p>'
    const hiddenMatch = findSentenceRange([withHidden], 'All checks passed.')
    expect(hiddenMatch?.range.toString()).toBe('All checks passed.')
    expect(hiddenMatch?.range.startContainer.parentElement?.tagName).toBe('P')
  })

  it('advances across cues that fired while unmounted and skips unrelated sibling mutations', async () => {
    const el = document.createElement('div')
    el.setAttribute('data-read-aloud-key', 'triple-yes')
    el.textContent = 'Yes. Yes. Yes.'
    const sibling = document.createElement('div')
    sibling.textContent = '0s'
    document.body.append(el, sibling)

    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame')
    const unmount = mountReadAloudHighlight()
    try {
      useReadAloudStore.setState({
        activeKey: 'triple-yes',
        highlightKey: 'triple-yes',
        status: 'playing',
        activeCue: { id: 1, text: 'Yes.' }
      })
      expect(highlights.get(READ_ALOUD_HIGHLIGHT_NAME)!.ranges[0]!.startOffset).toBe(0)

      // Unrelated sibling mutation while target is connected schedules zero repaints.
      rafSpy.mockClear()
      sibling.textContent = '1s'
      await Promise.resolve()
      expect(rafSpy).not.toHaveBeenCalled()

      // Unmount during cues 2 and 3, then remount on cue 3 -> lands on the 3rd "Yes." (offset 10).
      el.remove()
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      useReadAloudStore.setState({ activeCue: { id: 2, text: 'Yes.' } })
      useReadAloudStore.setState({ activeCue: { id: 3, text: 'Yes.' } })
      expect(highlights.has(READ_ALOUD_HIGHLIGHT_NAME)).toBe(false)

      const remounted = document.createElement('div')
      remounted.setAttribute('data-read-aloud-key', 'triple-yes')
      remounted.textContent = 'Yes. Yes. Yes.'
      document.body.appendChild(remounted)
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      expect(highlights.get(READ_ALOUD_HIGHLIGHT_NAME)!.ranges[0]!.startOffset).toBe(10)
    } finally {
      rafSpy.mockRestore()
      unmount()
    }
  })

  it('advances monotonically on repeated sentences, stays idempotent on same cue ID, clears on null/idle, and rediscovers remounted nodes', async () => {
    const el = document.createElement('div')
    el.setAttribute('data-read-aloud-key', 'assistant-1-all')
    el.textContent = 'Yes. Yes. Done.'
    document.body.appendChild(el)

    const unmount = mountReadAloudHighlight()
    try {
      useReadAloudStore.setState({
        activeKey: 'assistant-1-all',
        highlightKey: 'assistant-1-all',
        status: 'playing',
        activeCue: { id: 1, text: 'Yes.' }
      })
      const first = highlights.get(READ_ALOUD_HIGHLIGHT_NAME)!
      expect(first.priority).toBe(-1)
      expect(first.ranges[0]!.startOffset).toBe(0)
      expect(first.ranges[0]!.toString()).toBe('Yes.')

      // Repainting the same cue ID after a DOM mutation keeps the highlight on the first "Yes.".
      const note = document.createElement('span')
      note.textContent = ''
      el.appendChild(note)
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      expect(highlights.get(READ_ALOUD_HIGHLIGHT_NAME)!.ranges[0]!.startOffset).toBe(0)

      // Null cue (synthetic reference) clears highlight while preserving monotonic cursor.
      useReadAloudStore.setState({ activeCue: null })
      expect(highlights.has(READ_ALOUD_HIGHLIGHT_NAME)).toBe(false)

      // New cue ID for the second "Yes." advances past the first match.
      useReadAloudStore.setState({ activeCue: { id: 2, text: 'Yes.' } })
      const second = highlights.get(READ_ALOUD_HIGHLIGHT_NAME)!
      expect(second.ranges[0]!.startOffset).toBe(5)
      expect(second.ranges[0]!.toString()).toBe('Yes.')

      // Unmounting and remounting (e.g. virtualization or tab switch) while playing rediscovers the target.
      el.remove()
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      expect(highlights.has(READ_ALOUD_HIGHLIGHT_NAME)).toBe(false)
      const remounted = document.createElement('div')
      remounted.setAttribute('data-read-aloud-key', 'assistant-1-all')
      remounted.textContent = 'Yes. Yes. Done.'
      document.body.appendChild(remounted)
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      expect(highlights.get(READ_ALOUD_HIGHLIGHT_NAME)!.ranges[0]!.startOffset).toBe(5)

      // Going idle clears highlight completely.
      useReadAloudStore.setState({ status: 'idle', activeKey: null, highlightKey: null, activeCue: null })
      expect(highlights.has(READ_ALOUD_HIGHLIGHT_NAME)).toBe(false)

      // R10: a silent gap (null cue) after switching Voice Mode rows preserves the new row's cursor.
      const rowB = document.createElement('div')
      rowB.setAttribute('data-read-aloud-alias', 'message:B')
      rowB.textContent = 'Yes. Yes.'
      document.body.appendChild(rowB)
      useReadAloudStore.setState({
        activeKey: 'voice:turn-1',
        highlightKey: 'message:A',
        status: 'playing',
        activeCue: { id: 10, text: 'Yes.', targetKey: 'message:B' }
      })
      expect(highlights.get(READ_ALOUD_HIGHLIGHT_NAME)!.ranges[0]!.startOffset).toBe(0)
      useReadAloudStore.setState({ activeCue: null })
      expect(highlights.has(READ_ALOUD_HIGHLIGHT_NAME)).toBe(false)
      useReadAloudStore.setState({ activeCue: { id: 11, text: 'Yes.', targetKey: 'message:B' } })
      expect(highlights.get(READ_ALOUD_HIGHLIGHT_NAME)!.ranges[0]!.startOffset).toBe(5)
    } finally {
      unmount()
    }
  })

  it('finds keys containing NUL characters without CSS selector errors and honors voice aliases', () => {
    const fileKey = markdownFileSpeechKey('scope-a', 'docs/readme.md')
    const fileEl = document.createElement('article')
    fileEl.setAttribute('data-read-aloud-key', fileKey)
    const botEl = document.createElement('div')
    botEl.setAttribute('data-read-aloud-alias', 'bot-voice:b1:act1')
    document.body.append(fileEl, botEl)

    expect(findReadAloudTargets(fileKey)).toEqual([fileEl])
    expect(findReadAloudTargets('bot-voice:b1:act1')).toEqual([botEl])
  })
})
