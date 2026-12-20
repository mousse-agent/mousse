import { useReadAloudStore } from './readAloudStore'

export const READ_ALOUD_HIGHLIGHT_NAME = 'mousse-read-aloud'

const READ_ALOUD_TARGET_SELECTOR = '[data-read-aloud-key], [data-read-aloud-alias]'
const SKIP_SELECTOR =
  'svg, [data-find-ignore], [role="toolbar"], [data-streamdown="code-block-header"], [data-streamdown="code-block-actions"], pre'
const BLOCK_TAGS = new Set([
  'P', 'LI', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'TABLE', 'THEAD', 'TBODY',
  'TR', 'TD', 'TH', 'UL', 'OL', 'DIV', 'BR', 'HR', 'DETAILS', 'SUMMARY', 'SECTION'
])
const TRAILING_PUNCT_RE = /[.!?…"'”’)]/
const WORD_TOKEN_RE = /[\p{L}\p{N}]+/gu

interface CharPos {
  node: Text
  start: number
  end: number
}

interface IndexedText {
  text: string
  positions: Array<CharPos | null>
}

export interface SentenceRangeMatch {
  range: Range
  start: number
  end: number
}

function highlightsSupported(): boolean {
  return typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined'
}

function normalizeChar(ch: string): string {
  if (/^[“”«»„]$/.test(ch)) return '"'
  if (/^[‘’]$/.test(ch)) return "'"
  if (/^\s+$/.test(ch)) return ' '
  return ch.toLowerCase()
}

function normalizeCueText(input: string): string {
  let out = ''
  let lastSpace = true
  for (let i = 0; i < input.length; ) {
    const cp = input.codePointAt(i)!
    const step = cp > 0xffff ? 2 : 1
    const norm = normalizeChar(input.slice(i, i + step))
    i += step
    if (norm === ' ') {
      if (!lastSpace) {
        out += ' '
        lastSpace = true
      }
      continue
    }
    out += norm
    lastSpace = false
  }
  return out.trim()
}

function buildIndexedText(containers: readonly Element[]): IndexedText {
  let text = ''
  const positions: Array<CharPos | null> = []

  const pushSpace = (): void => {
    if (text === '' || text.endsWith(' ')) return
    text += ' '
    positions.push(null)
  }

  const pushTextNode = (node: Text): void => {
    const raw = node.data
    for (let i = 0; i < raw.length; ) {
      const cp = raw.codePointAt(i)!
      const step = cp > 0xffff ? 2 : 1
      const norm = normalizeChar(raw.slice(i, i + step))
      const start = i
      const end = i + step
      i = end
      if (norm === ' ') {
        if (text === '' || text.endsWith(' ')) continue
        text += ' '
        positions.push({ node, start, end })
        continue
      }
      for (let j = 0; j < norm.length; j += 1) {
        text += norm[j]!
        positions.push({ node, start, end })
      }
    }
  }

  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      pushTextNode(node as Text)
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const element = node as Element
    if (element.matches(SKIP_SELECTOR)) return
    const isBlock = BLOCK_TAGS.has(element.tagName)
    if (isBlock) pushSpace()
    for (const child of Array.from(element.childNodes)) visit(child)
    if (isBlock) pushSpace()
  }

  for (const container of containers) {
    visit(container)
    pushSpace()
  }

  return { text, positions }
}

function makeRange(positions: readonly (CharPos | null)[], start: number, end: number): Range | null {
  let firstIdx = Math.max(0, start)
  while (firstIdx < end && !positions[firstIdx]) firstIdx += 1
  let lastIdx = Math.min(positions.length - 1, end - 1)
  while (lastIdx >= firstIdx && !positions[lastIdx]) lastIdx -= 1
  if (firstIdx > lastIdx) return null
  const first = positions[firstIdx]
  const last = positions[lastIdx]
  if (!first || !last) return null
  const range = document.createRange()
  range.setStart(first.node, first.start)
  range.setEnd(last.node, last.end)
  return range
}

function tokenize(text: string): Array<{ word: string; start: number; end: number }> {
  const tokens: Array<{ word: string; start: number; end: number }> = []
  for (const match of text.matchAll(WORD_TOKEN_RE)) {
    tokens.push({ word: match[0], start: match.index, end: match.index + match[0].length })
  }
  return tokens
}

/** Finds a sentence cue inside `containers` starting at `searchFrom`, mapping normalized chars back to exact UTF-16 DOM offsets. */
export function findSentenceRange(
  containers: readonly Element[],
  cueText: string,
  searchFrom = 0
): SentenceRangeMatch | null {
  if (containers.length === 0) return null
  const needle = normalizeCueText(cueText)
  if (!needle) return null
  const indexed = buildIndexedText(containers)
  if (!indexed.text) return null
  const from = Math.max(0, Math.min(searchFrom, indexed.text.length))

  const exactAt = indexed.text.indexOf(needle, from)
  if (exactAt >= 0) {
    const end = exactAt + needle.length
    const range = makeRange(indexed.positions, exactAt, end)
    if (range) return { range, start: exactAt, end }
  }

  const cueTokens = tokenize(needle)
  if (cueTokens.length === 0) return null
  const domTokens = tokenize(indexed.text)
  const firstCandidate = domTokens.findIndex((token) => token.start >= from)
  if (firstCandidate < 0) return null
  const limit = domTokens.length - cueTokens.length
  for (let i = firstCandidate; i <= limit; i += 1) {
    let matches = true
    for (let k = 0; k < cueTokens.length; k += 1) {
      if (domTokens[i + k]!.word !== cueTokens[k]!.word) {
        matches = false
        break
      }
    }
    if (!matches) continue
    const start = domTokens[i]!.start
    let end = domTokens[i + cueTokens.length - 1]!.end
    while (end < indexed.text.length && indexed.positions[end] && TRAILING_PUNCT_RE.test(indexed.text[end]!)) {
      end += 1
    }
    const range = makeRange(indexed.positions, start, end)
    if (range) return { range, start, end }
  }
  return null
}

/** Finds all mounted DOM elements registered for `key` (via primary key or voice alias), in document order. */
export function findReadAloudTargets(key: string): Element[] {
  const matches: Element[] = []
  for (const element of Array.from(document.querySelectorAll(READ_ALOUD_TARGET_SELECTOR))) {
    if (element.getAttribute('data-read-aloud-key') === key || element.getAttribute('data-read-aloud-alias') === key) {
      matches.push(element)
    }
  }
  return matches
}

function sameElementList(a: readonly Element[], b: readonly Element[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Mounts the zero-mutation Read Aloud sentence highlighter. Subscribes to `useReadAloudStore` and
 * observes DOM mutations only while playback is active or paused so remounted rows and switched
 * tabs pick the highlight back up automatically.
 */
export function mountReadAloudHighlight(): () => void {
  if (!highlightsSupported()) return () => undefined

  let trackKey: string | null = null
  let lastCueId: number | null = null
  let matchStart = 0
  let matchEnd = 0
  let lastElements: Element[] = []
  let frame = 0
  let observing = false

  const clearHighlight = (): void => {
    CSS.highlights.delete(READ_ALOUD_HIGHLIGHT_NAME)
  }

  const resetTracking = (): void => {
    trackKey = null
    lastCueId = null
    matchStart = 0
    matchEnd = 0
    lastElements = []
  }

  const paint = (): void => {
    frame = 0
    const { status, highlightKey, activeCue } = useReadAloudStore.getState()
    if (status === 'idle') {
      resetTracking()
      clearHighlight()
      return
    }
    if (status !== 'playing' && status !== 'paused') {
      clearHighlight()
      return
    }
    const targetKey = activeCue?.targetKey ?? highlightKey
    if (!targetKey) {
      resetTracking()
      clearHighlight()
      return
    }
    if (!activeCue) {
      // Synthetic reference or inter-chunk silence: clear visually while preserving matchEnd for monotonic advance.
      clearHighlight()
      return
    }
    const elements = findReadAloudTargets(targetKey)
    if (elements.length === 0) {
      lastElements = []
      clearHighlight()
      return
    }
    const elementsChanged = !sameElementList(elements, lastElements)
    if (targetKey !== trackKey) {
      trackKey = targetKey
      lastCueId = null
      matchStart = 0
      matchEnd = 0
    }
    // Same cue repaints from matchStart so DOM mutations never jump forward to a repeated sentence.
    const searchFrom = activeCue.id === lastCueId ? matchStart : matchEnd
    let found = findSentenceRange(elements, activeCue.text, searchFrom)
    if (!found && elementsChanged && searchFrom > 0) {
      found = findSentenceRange(elements, activeCue.text, 0)
    }
    lastElements = elements
    if (!found) {
      clearHighlight()
      return
    }
    lastCueId = activeCue.id
    matchStart = found.start
    matchEnd = found.end
    const highlight = new Highlight(found.range)
    // Sit behind Find-in-chat (priority 0/1) and quote-jump highlights.
    highlight.priority = -1
    CSS.highlights.set(READ_ALOUD_HIGHLIGHT_NAME, highlight)
  }

  const schedulePaint = (): void => {
    if (frame) return
    frame = requestAnimationFrame(paint)
  }

  const observer = new MutationObserver((records) => {
    let relevant = false
    for (const record of records) {
      const target = record.target instanceof Element ? record.target : record.target.parentElement
      if (target && target.closest('[data-find-ignore]')) continue
      relevant = true
      break
    }
    if (relevant) schedulePaint()
  })

  const syncObserver = (status: string): void => {
    const shouldObserve = status === 'playing' || status === 'paused'
    if (shouldObserve === observing) return
    if (shouldObserve && document.body) {
      observer.observe(document.body, { childList: true, subtree: true, characterData: true })
      observing = true
    } else if (!shouldObserve) {
      observer.disconnect()
      observing = false
    }
  }

  const unsubscribe = useReadAloudStore.subscribe((state, prev) => {
    if (
      state.status === prev.status &&
      state.highlightKey === prev.highlightKey &&
      state.activeCue?.id === prev.activeCue?.id &&
      state.activeCue?.text === prev.activeCue?.text &&
      state.activeCue?.targetKey === prev.activeCue?.targetKey
    ) {
      return
    }
    syncObserver(state.status)
    paint()
  })

  const initial = useReadAloudStore.getState()
  syncObserver(initial.status)
  paint()

  return () => {
    unsubscribe()
    if (observing) observer.disconnect()
    if (frame) cancelAnimationFrame(frame)
    frame = 0
    resetTracking()
    clearHighlight()
  }
}
