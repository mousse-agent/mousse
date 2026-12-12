// @vitest-environment jsdom
/**
 * The keys and zoom of a file viewer, as pure rules: which presses zoom the file or take it full screen, the tooltips
 * that name them on each platform, the wheel and pinch steps, who holds the app's zoom keys, and a PDF's page sizes,
 * zoom ladder, reading place and whole-pixel placement.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isFullScreenKey, typingTarget, viewerZoomKey, wheelZoomStepper, withShortcut } from '../../src/renderer/components/fileViewer/viewerKeys'
import { fitImageZoom, stepImageZoom } from '../../src/renderer/components/fileViewer/ImageViewer'
import { holdZoomKeys, zoomKeysHeld } from '../../src/renderer/lib/zoomKeys'
import { anchorAt, layoutPages, pageLeft, pdfPageWidth, PDF_CSS_UNITS, PDF_MAX_ZOOM, PDF_MIN_ZOOM, pointOf, stepPdfZoom } from '../../src/renderer/components/documents/pdfLayout'

const key = (key: string, code: string, extra: Partial<KeyboardEventInit> & { target?: EventTarget | null } = {}) =>
  ({ key, code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, target: null, ...extra })

describe('the zoom keys of a viewer', () => {
  it('are Control with + or =, - and 0 on Windows and Linux, and Command on a Mac', () => {
    expect(viewerZoomKey(key('=', 'Equal', { ctrlKey: true }), false)).toBe('in')
    expect(viewerZoomKey(key('+', 'Equal', { ctrlKey: true, shiftKey: true }), false)).toBe('in')
    expect(viewerZoomKey(key('+', 'NumpadAdd', { ctrlKey: true }), false)).toBe('in')
    expect(viewerZoomKey(key('-', 'Minus', { ctrlKey: true }), false)).toBe('out')
    expect(viewerZoomKey(key('0', 'Digit0', { ctrlKey: true }), false)).toBe('reset')
    expect(viewerZoomKey(key('=', 'Equal', { metaKey: true }), true)).toBe('in')
    // Control on a Mac, Command elsewhere, Alt, or no modifier: not a zoom key.
    expect(viewerZoomKey(key('=', 'Equal', { ctrlKey: true }), true)).toBeUndefined()
    expect(viewerZoomKey(key('=', 'Equal', { metaKey: true }), false)).toBeUndefined()
    expect(viewerZoomKey(key('=', 'Equal', { ctrlKey: true, altKey: true }), false)).toBeUndefined()
    expect(viewerZoomKey(key('=', 'Equal'), false)).toBeUndefined()
  })

  it('name their shortcut in each control\'s tooltip, as the platform writes it', () => {
    expect(withShortcut('Zoom in', 'in', false)).toBe('Zoom in (Ctrl+=)')
    expect(withShortcut('Zoom out', 'out', false)).toBe('Zoom out (Ctrl+-)')
    expect(withShortcut('Actual size', 'reset', false)).toBe('Actual size (Ctrl+0)')
    expect(withShortcut('Zoom in', 'in', true)).toBe('Zoom in (⌘+)')
    expect(withShortcut('Actual size', 'reset', true)).toBe('Actual size (⌘0)')
    expect(withShortcut('Full screen', 'full', true)).toBe('Full screen (F)')
    expect(withShortcut('Exit full screen', 'exit', false)).toBe('Exit full screen (Esc)')
  })

  it('step once per wheel notch, and once per pinch that adds up to one, in its direction', () => {
    const step = wheelZoomStepper()
    expect(step(-100)).toBe(1)
    expect(step(120)).toBe(-1)
    // A pinch: small deltas, one step when they add up.
    expect([step(-10), step(-15), step(-20), step(-10)]).toEqual([0, 0, 0, 1])
    // Turning back starts again.
    expect([step(-30), step(30), step(30)]).toEqual([0, 0, -1])
    // Lines or pages (deltaMode 1, 2): each notch is a step.
    expect(step(3, 1)).toBe(-1)
  })
})

describe('F for full screen', () => {
  it('is F alone, outside text fields, the code editor and players', () => {
    expect(isFullScreenKey(key('f', 'KeyF'))).toBe(true)
    expect(isFullScreenKey(key('F', 'KeyF'))).toBe(true)
    for (const extra of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { repeat: true }]) expect(isFullScreenKey(key('f', 'KeyF', extra))).toBe(false)
    const field = document.createElement('input')
    const editor = document.createElement('div')
    editor.className = 'monaco-editor'
    const inEditor = document.createElement('span')
    editor.append(inEditor)
    const video = document.createElement('video')
    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    document.body.append(field, editor, video, editable)
    for (const target of [field, inEditor, video, editable]) expect(isFullScreenKey(key('f', 'KeyF', { target }))).toBe(false)
    expect(typingTarget(inEditor)).toBe(true)
    expect(isFullScreenKey(key('f', 'KeyF', { target: document.body }))).toBe(true)
    document.body.replaceChildren()
  })
})

describe('the app\'s zoom keys', () => {
  afterEach(() => { Reflect.deleteProperty(window, 'mousse') })

  it('stand aside while any viewer or page holds them, and come back when the last lets go', () => {
    const pageKeyboard = vi.fn(async () => undefined)
    ;(window as unknown as { mousse: unknown }).mousse = { zoom: { pageKeyboard } }
    const viewer = {}
    const page = {}
    holdZoomKeys(viewer, true)
    holdZoomKeys(viewer, true)
    holdZoomKeys(page, true)
    expect(pageKeyboard.mock.calls).toEqual([[true]])
    // The browser page lets go while the viewer still holds them: the app does not get them back yet.
    holdZoomKeys(page, false)
    expect(zoomKeysHeld()).toBe(true)
    expect(pageKeyboard.mock.calls).toEqual([[true]])
    holdZoomKeys(viewer, false)
    holdZoomKeys(viewer, false)
    expect(pageKeyboard.mock.calls).toEqual([[true], [false]])
    expect(zoomKeysHeld()).toBe(false)
  })
})

describe('a PDF\'s zoom', () => {
  const view = { width: 828, height: 1000 }

  it('fits the width, a whole page, or shows a share of its actual size (96 pixels to the inch)', () => {
    expect(pdfPageWidth('width', view, 612, 1.294, 28)).toBe(800)
    // A letter page whole: as tall as the view allows, by its shape.
    const fitted = pdfPageWidth('page', view, 612, 1.294, 28)
    expect(Math.round(fitted * 1.294)).toBeLessThanOrEqual(1000 - 16 - 14)
    expect(fitted).toBeLessThan(800)
    // A wide page whole is held by the width instead.
    expect(pdfPageWidth('page', view, 842, 0.707, 28)).toBe(800)
    expect(pdfPageWidth(1, view, 612, 1.294)).toBe(Math.round(612 * PDF_CSS_UNITS))
    expect(pdfPageWidth(1, view, 612, 1.294)).toBe(816)
    expect(pdfPageWidth(99, view, 612, 1.294)).toBe(Math.round(612 * PDF_CSS_UNITS * PDF_MAX_ZOOM))
  })

  it('steps along its ladder within its bounds, from any zoom shown', () => {
    expect(stepPdfZoom(1, 1)).toBe(1.1)
    expect(stepPdfZoom(1, -1)).toBe(0.9)
    expect(stepPdfZoom(0.48, 1)).toBe(0.5)
    expect(stepPdfZoom(0.48, -1)).toBe(0.33)
    expect(stepPdfZoom(PDF_MAX_ZOOM, 1)).toBe(PDF_MAX_ZOOM)
    expect(stepPdfZoom(PDF_MIN_ZOOM, -1)).toBe(PDF_MIN_ZOOM)
  })

  it('keeps the reader on the same page and line when the pages are laid out again', () => {
    const narrow = layoutPages([1.294, 1.294, 1.294, 1.294], () => 400)
    const wide = layoutPages([1.294, 1.294, 1.294, 1.294], () => 1200)
    // A quarter of the way down the third page.
    const y = narrow.boxes[2]!.top + narrow.boxes[2]!.height / 4
    const anchor = anchorAt(narrow.boxes, y, 214, 428)!
    expect(anchor).toMatchObject({ index: 2, down: 0.25, across: 0.5 })
    const point = pointOf(wide.boxes, anchor, 1228)!
    expect(point.y).toBeCloseTo(wide.boxes[2]!.top + wide.boxes[2]!.height / 4, 5)
    expect(point.x).toBe(614)
  })

  it('places each page on a whole device pixel, wherever the view starts in the window', () => {
    // The view starts 0.4 px into a pixel; an odd gap would centre the page half a pixel off.
    const left = pageLeft(801, 600, 10.4, 1)
    expect(Number.isInteger(10.4 + left)).toBe(true)
    expect(Math.abs(left - 100.5)).toBeLessThanOrEqual(0.5)
    const sharp = pageLeft(801, 600, 10.25, 2)
    expect(Number.isInteger((10.25 + sharp) * 2)).toBe(true)
  })
})

describe('a picture\'s zoom', () => {
  it('fits a picture whole, never past its own size, and steps along its ladder', () => {
    expect(fitImageZoom({ width: 2400, height: 1600 }, { width: 600, height: 600 })).toBe(0.25)
    expect(fitImageZoom({ width: 320, height: 200 }, { width: 600, height: 600 })).toBe(1)
    expect(stepImageZoom(0.25, 1)).toBe(0.33)
    expect(stepImageZoom(1, 1)).toBe(1.25)
    expect(stepImageZoom(0.17, -1)).toBe(0.1)
    expect(stepImageZoom(8, 1)).toBe(8)
  })
})

describe('a menu opened over a file shown full screen', () => {
  it('opens inside it, where the top layer shows it, and on the page again once full screen ends', async () => {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { FloatingPortal } = await import('../../src/renderer/lib/floatingLayer')
    const { setTopLayerHost } = await import('../../src/renderer/lib/topLayerHost')
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const full = document.createElement('div')
    const mount = document.createElement('div')
    document.body.append(full, mount)
    const root = createRoot(mount)
    setTopLayerHost(full)
    await act(async () => root.render(createElement(FloatingPortal, null, createElement('div', { className: 'menu' }))))
    expect(full.querySelector('.menu')).not.toBeNull()
    await act(async () => root.render(null))
    setTopLayerHost(null)
    await act(async () => root.render(createElement(FloatingPortal, null, createElement('div', { className: 'menu' }))))
    expect(full.querySelector('.menu')).toBeNull()
    expect(document.body.querySelector(':scope > .menu')).not.toBeNull()
    await act(async () => root.unmount())
    document.body.replaceChildren()
  })
})

describe('text selected on a PDF page', () => {
  it('is selected again once the page\'s text layer is drawn anew', async () => {
    const { selectAgain, selectionIn } = await import('../../src/renderer/components/documents/textSelection')
    const layer = (words: string[]) => {
      const host = document.createElement('div')
      for (const word of words) { const span = document.createElement('span'); span.textContent = word; host.append(span) }
      document.body.append(host)
      return host
    }
    const before = layer(['The quick ', 'brown fox ', 'jumps'])
    const range = document.createRange()
    range.setStart(before.childNodes[0]!.firstChild!, 4)
    range.setEnd(before.childNodes[1]!.firstChild!, 5)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
    const kept = selectionIn(before)
    expect(kept).toEqual({ start: 4, end: 15 })
    before.remove()
    // The same text in new spans, as a text layer drawn at another size.
    const after = layer(['The quick ', 'brown fox ', 'jumps'])
    selectAgain(after, kept!)
    expect(window.getSelection()!.toString()).toBe('quick brown')
    // A selection outside the layer is not its own.
    const elsewhere = document.createElement('p')
    elsewhere.textContent = 'elsewhere'
    document.body.append(elsewhere)
    window.getSelection()!.selectAllChildren(elsewhere)
    expect(selectionIn(after)).toBeNull()
    document.body.replaceChildren()
  })
})

describe('a kept PDF selection', () => {
  it('is not put back over a newer selection the reader made while the page redrew', async () => {
    const { restoreSelection } = await import('../../src/renderer/components/documents/textSelection')
    const page = document.createElement('div')
    page.innerHTML = '<span>The quick </span><span>brown fox</span>'
    const other = document.createElement('p')
    other.textContent = 'a newer choice'
    document.body.append(page, other)
    // The reader selected other text meanwhile: it stays.
    window.getSelection()!.selectAllChildren(other)
    expect(restoreSelection(page, { start: 4, end: 9 })).toBe(false)
    expect(window.getSelection()!.toString()).toBe('a newer choice')
    // Nothing selected since (the redraw dropped the old selection): the kept text is selected again.
    window.getSelection()!.removeAllRanges()
    expect(restoreSelection(page, { start: 4, end: 9 })).toBe(true)
    expect(window.getSelection()!.toString()).toBe('quick')
    document.body.replaceChildren()
  })
})

describe('a PDF selection across Find\'s marks', () => {
  it('stays on the same text when the marks replace the text it spans', async () => {
    const { keepSelectionAround } = await import('../../src/renderer/components/documents/textSelection')
    const page = document.createElement('div')
    page.innerHTML = '<span>The quick </span><span>fox jumps</span>'
    document.body.append(page)
    const range = document.createRange()
    range.setStart(page.childNodes[0]!.firstChild!, 4)
    range.setEnd(page.childNodes[1]!.firstChild!, 3)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
    expect(window.getSelection()!.toString()).toBe('quick fox')
    // Find marks "quick": the first span's text is replaced by new nodes, as `applyHighlights` does.
    keepSelectionAround(page, () => {
      const span = page.childNodes[0] as HTMLElement
      const mark = document.createElement('mark')
      mark.textContent = 'quick'
      span.replaceChildren(document.createTextNode('The '), mark, document.createTextNode(' '))
    })
    expect(window.getSelection()!.toString()).toBe('quick fox')
    document.body.replaceChildren()
  })
})
