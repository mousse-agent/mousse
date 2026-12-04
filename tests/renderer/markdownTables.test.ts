// @vitest-environment jsdom
/**
 * A reply's table fits the reply's width while its columns can wrap. A cell with long text keeps a readable width
 * instead of shrinking to a few words, and when the table is wider than the reply, the edge with more to see is
 * marked so that edge fades out.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Markdown } from '../../src/renderer/chat/components/agent-elements/markdown'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const TABLE = [
  '| Project | Goal |',
  '|---|---|',
  '| Sync | Keep threads matching across every computer, even when one is offline for days. |',
].join('\n')

let root: Root
let host: HTMLElement

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function draw(widths?: { content: number; box: number }) {
  if (widths) {
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', { configurable: true, get() { return this.classList.contains('an-md-table-wrap') ? widths.content : 0 } })
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return this.classList.contains('an-md-table-wrap') ? widths.box : 0 } })
  }
  act(() => root.render(createElement(Markdown, { content: TABLE })))
  return host.querySelector<HTMLElement>('.an-md-table-wrap')!
}

describe('a reply\'s table', () => {
  afterEach(() => {
    delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth
  })

  it('keeps a readable width for a cell with long text, and lets short cells size to their words', () => {
    draw()
    const [name, goal] = host.querySelectorAll('td')
    expect(goal.classList.contains('an-md-td-long')).toBe(true)
    expect(name.classList.contains('an-md-td-long')).toBe(false)
  })

  it('marks no edge when the table fits', () => {
    const wrap = draw({ content: 600, box: 600 })
    expect(wrap.hasAttribute('data-more-left')).toBe(false)
    expect(wrap.hasAttribute('data-more-right')).toBe(false)
  })

  it('marks the edge with more to see as the table scrolls sideways', () => {
    const wrap = draw({ content: 900, box: 600 })
    expect(wrap.hasAttribute('data-more-left')).toBe(false)
    expect(wrap.hasAttribute('data-more-right')).toBe(true)

    let left = 150
    Object.defineProperty(wrap, 'scrollLeft', { configurable: true, get: () => left })
    act(() => { wrap.dispatchEvent(new Event('scroll')) })
    expect(wrap.hasAttribute('data-more-left')).toBe(true)
    expect(wrap.hasAttribute('data-more-right')).toBe(true)

    left = 300
    act(() => { wrap.dispatchEvent(new Event('scroll')) })
    expect(wrap.hasAttribute('data-more-left')).toBe(true)
    expect(wrap.hasAttribute('data-more-right')).toBe(false)
  })
})
