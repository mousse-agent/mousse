// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@monaco-editor/react', () => ({ default: () => null }))
vi.mock('../../src/renderer/utils/monacoTheme', () => ({ applyEditorTheme: () => undefined, MOUSSE_EDITOR_THEME: 'mousse' }))

const { MarkdownDocumentEditor } = await import('../../src/renderer/components/editors/MarkdownDocumentEditor')

let root: Root
let host: HTMLElement

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  window.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const preview = () => host.querySelector<HTMLElement>('.markdown-reading')!
const wheel = (deltaY: number, ctrlKey: boolean) => {
  const event = new WheelEvent('wheel', { deltaY, ctrlKey, bubbles: true, cancelable: true })
  act(() => { preview().dispatchEvent(event) })
  return event
}

describe('Markdown preview reading choices', () => {
  it('puts the text size, margins and wrap on the preview', async () => {
    await act(async () => root.render(createElement(MarkdownDocumentEditor, {
      value: '# Hi', viewMode: 'preview', showViewTabs: false, wordWrap: true, previewZoom: 1.3, previewMargin: '12px'
    })))
    expect(preview().classList.contains('wrap')).toBe(true)
    expect(preview().style.getPropertyValue('--markdown-reading-zoom')).toBe('1.3')
    expect(preview().style.getPropertyValue('--markdown-reading-margin')).toBe('12px')
  })

  it('steps the size with Ctrl and the wheel, adding up small pinch deltas, and leaves plain scrolling alone', async () => {
    const step = vi.fn()
    await act(async () => root.render(createElement(MarkdownDocumentEditor, {
      value: '# Hi', viewMode: 'preview', showViewTabs: false, onPreviewZoomStep: step
    })))

    expect(wheel(-100, true).defaultPrevented).toBe(true)
    expect(step).toHaveBeenLastCalledWith(1)
    wheel(100, true)
    expect(step).toHaveBeenLastCalledWith(-1)

    step.mockClear()
    wheel(-20, true)
    wheel(-20, true)
    expect(step).not.toHaveBeenCalled()
    wheel(-20, true)
    expect(step).toHaveBeenCalledExactlyOnceWith(1)

    step.mockClear()
    expect(wheel(-100, false).defaultPrevented).toBe(false)
    expect(step).not.toHaveBeenCalled()
  })
})
