import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Markdown } from '../../../src/renderer/chat/components/agent-elements/markdown'
import '../../../src/renderer/styles/app.css'

const PATH = 'src/renderer/chat/components/agent-elements/utils/format-tool-with-a-rather-long-name.ts'
const URL = 'https://github.com/mousse-agent/mousse/blob/master/src/renderer/chat/components/agent-elements/agent-ui.css'
const CODE = 'tests/renderer/markdownTablesAndOtherLongTestFileNames.test.ts'

/** Each case is one reply holding one table, and the reply width it is drawn at. */
const CASES: Record<string, { width: number; table: string }> = {
  // Long unbroken text in each form a reply writes it (plain text, a link, inline code) in two columns of a reply in
  // the main column. Beside them, a short cell and a column of ordinary words.
  unbroken: {
    width: 720,
    table: [
      '| File | Where | Also | Note |',
      '|---|---|---|---|',
      `| Format | ${PATH} | \`${CODE}\` | Keeps reading as ordinary words here |`,
      `| Styles | <${URL}> | ${PATH} | Keeps reading as ordinary words here |`,
    ].join('\n'),
  },
  // A long path in the narrow side panel.
  panel: {
    width: 360,
    table: ['| File | Where |', '|---|---|', `| Format | ${PATH} |`, `| Test | \`${CODE}\` |`].join('\n'),
  },
  // Many columns of short cells: they stay on one line, so this table still scrolls sideways.
  many: {
    width: 720,
    table: [
      `| ${Array.from({ length: 12 }, (_, index) => `Column ${index + 1}`).join(' | ')} |`,
      `|${'---|'.repeat(12)}`,
      `| ${Array.from({ length: 12 }, () => 'Ready to merge').join(' | ')} |`,
    ].join('\n'),
  },
}

const root = createRoot(document.getElementById('root')!)
const errors: string[] = []
window.addEventListener('error', (event) => errors.push(event.message))
window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)))

const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()))

/** The laid-out boxes of each word of a cell's text: one box for a word on one line, one per line for a broken word. */
function wordBoxes(cell: Element): DOMRect[][] {
  const words: DOMRect[][] = []
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent ?? ''
    for (const match of text.matchAll(/\S+/g)) {
      const range = document.createRange()
      range.setStart(node, match.index!)
      range.setEnd(node, match.index! + match[0].length)
      words.push(Array.from(range.getClientRects()).filter((box) => box.width > 0))
    }
  }
  return words
}

/** The widest word of a cell that lies on one line. */
function widestWord(cell: Element): number {
  return Math.max(0, ...wordBoxes(cell).filter((boxes) => boxes.length === 1).map((boxes) => boxes[0]!.width))
}

/** Whether any single word of a cell spans more than one line. */
function hasBrokenWord(cell: Element): boolean {
  return wordBoxes(cell).some((boxes) => new Set(boxes.map((box) => Math.round(box.top))).size > 1)
}

function measure() {
  const wrap = document.querySelector<HTMLElement>('.an-md-table-wrap')!
  // The lines a cell's text takes: one per distinct top among its text's boxes (the row may be taller than the text).
  const lines = (cell: Element) => {
    const range = document.createRange()
    range.selectNodeContents(cell)
    const tops = Array.from(range.getClientRects()).filter((box) => box.width > 0).map((box) => Math.round(box.top))
    return tops.filter((top, index) => !tops.slice(0, index).some((other) => Math.abs(other - top) < 4)).length
  }
  return {
    wrap: wrap.clientWidth,
    content: wrap.scrollWidth,
    cells: Array.from(wrap.querySelectorAll('td')).map((cell) => {
      const style = getComputedStyle(cell)
      return {
        className: cell.className,
        text: (cell.textContent ?? '').slice(0, 40),
        width: cell.getBoundingClientRect().width,
        lines: lines(cell),
        wrap: `${style.overflowWrap} ${style.wordBreak}`,
        widestWord: widestWord(cell),
        brokenWords: hasBrokenWord(cell),
      }
    }),
  }
}

;(window as unknown as { qa: unknown }).qa = {
  cases: () => Object.keys(CASES),
  show: (name: string) => flushSync(() => root.render(
    <div style={{ width: CASES[name]!.width }}>
      <Markdown key={name} content={CASES[name]!.table} />
    </div>,
  )),
  ready: () => Boolean(document.querySelector('.an-md-table-wrap td')),
  frames: async (count: number) => { for (let index = 0; index < count; index++) await frame() },
  measure,
  errors: () => errors,
  unmount: () => root.unmount(),
}
