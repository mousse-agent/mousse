// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DOC_MAX_ZOOM,
  DOC_MIN_ZOOM,
  currentPageNumber,
  findMatchRanges,
  layoutPages,
  pageDisplayWidth,
  stepZoom,
  visiblePageIndices
} from '../../src/renderer/components/documents/pdfLayout'
import { createWorkerClient } from '../../src/renderer/components/documents/workerRpc'
import { MAX_OFFICE_PREVIEW_BYTES } from '../../src/renderer/components/documents/DocumentViewer'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useFileWorkspaceStore } from '../../src/renderer/stores/filesStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@monaco-editor/react', () => ({ default: () => null }))
vi.mock('../../src/renderer/components/editors/MarkdownDocumentEditor', () => ({ MarkdownDocumentEditor: () => null }))
vi.mock('../../src/renderer/components/FileTree', () => ({
  FileTreeToolbar: () => null,
  FileTree: ({ onSelectFile }: { onSelectFile: (path: string) => void }) =>
    createElement('div', null,
      createElement('button', { type: 'button', className: 'open-pdf', onClick: () => onSelectFile('notes/report.pdf') }, 'report.pdf'),
      createElement('button', { type: 'button', className: 'open-docx', onClick: () => onSelectFile('docs/spec.docx') }, 'spec.docx'),
      createElement('button', { type: 'button', className: 'open-xlsx', onClick: () => onSelectFile('data/budget.xlsx') }, 'budget.xlsx'),
      createElement('button', { type: 'button', className: 'open-pptx', onClick: () => onSelectFile('slides/deck.pptx') }, 'deck.pptx'))
}))

// Stub the lazy engine chunks so jsdom tests observe the real FilesPanel, BotFilePane and DocumentViewer routing
// without requiring Chromium's Canvas/WebWorker/WASM runtime.
vi.mock('../../src/renderer/components/documents/PdfDocumentViewer', () => ({
  default: ({ path, data, compact }: { path: string; data: Uint8Array; compact?: boolean }) =>
    createElement('div', { 'data-testid': 'mock-doc-engine', 'data-kind': 'pdf', 'data-path': path, 'data-bytes': String(data.byteLength), 'data-compact': String(Boolean(compact)) })
}))
vi.mock('../../src/renderer/components/documents/DocxDocumentViewer', () => ({
  default: ({ path, data, compact }: { path: string; data: Uint8Array; compact?: boolean }) =>
    createElement('div', { 'data-testid': 'mock-doc-engine', 'data-kind': 'docx', 'data-path': path, 'data-bytes': String(data.byteLength), 'data-compact': String(Boolean(compact)) })
}))
vi.mock('../../src/renderer/components/documents/XlsxDocumentViewer', () => ({
  default: ({ path, data, compact }: { path: string; data: Uint8Array; compact?: boolean }) =>
    createElement('div', { 'data-testid': 'mock-doc-engine', 'data-kind': 'xlsx', 'data-path': path, 'data-bytes': String(data.byteLength), 'data-compact': String(Boolean(compact)) })
}))
vi.mock('../../src/renderer/components/documents/PptxDocumentViewer', () => ({
  default: ({ path, data, compact }: { path: string; data: Uint8Array; compact?: boolean }) =>
    createElement('div', { 'data-testid': 'mock-doc-engine', 'data-kind': 'pptx', 'data-path': path, 'data-bytes': String(data.byteLength), 'data-compact': String(Boolean(compact)) })
}))

const { FilesPanel } = await import('../../src/renderer/components/FilesPanel')
const { BotFilePane } = await import('../../src/renderer/components/bots/BotFiles')
const { DocumentViewer } = await import('../../src/renderer/components/documents/DocumentViewer')

describe('document pagination, zoom and find helpers', () => {
  it('steps zoom cleanly within bounds', () => {
    expect(stepZoom(1, 1)).toBeGreaterThan(1)
    expect(stepZoom(1, -1)).toBeLessThan(1)
    expect(stepZoom(DOC_MAX_ZOOM, 1)).toBe(DOC_MAX_ZOOM)
    expect(stepZoom(DOC_MIN_ZOOM, -1)).toBe(DOC_MIN_ZOOM)
  })

  it('computes fit-width and explicit-zoom display widths with a safe floor', () => {
    expect(pageDisplayWidth(800, null, 612, 28)).toBe(772)
    expect(pageDisplayWidth(100, null, 612, 28)).toBe(160)
    expect(pageDisplayWidth(800, 1.5, 600, 28)).toBe(900)
  })

  it('virtualizes visible pages plus buffer and tracks the active page number', () => {
    const { boxes, totalHeight } = layoutPages(Array.from({ length: 20 }, () => 1.5), () => 400)
    expect(boxes).toHaveLength(20)
    expect(totalHeight).toBeGreaterThan(20 * 600)

    expect(visiblePageIndices(boxes, 0, 700, 1)).toEqual([0, 1, 2])
    expect(currentPageNumber(boxes, 0, 700)).toBe(1)

    const midScroll = boxes[10]!.top
    const midVisible = visiblePageIndices(boxes, midScroll, 700, 1)
    expect(midVisible).toContain(10)
    expect(midVisible[0]).toBe(9)
    expect(midVisible.at(-1)).toBeLessThanOrEqual(12)
    expect(currentPageNumber(boxes, midScroll, 700)).toBe(11)
  })

  it('finds case-insensitive non-overlapping matches in original string coordinates', () => {
    expect(findMatchRanges('Alpha beta ALPHA', 'alpha')).toEqual([
      { start: 0, end: 5 },
      { start: 11, end: 16 }
    ])
    expect(findMatchRanges('nothing here', '   ')).toEqual([])
    // `İ` expands to two code units under toLowerCase(); returned offsets must still slice the original string.
    const turkish = 'İcat'
    const hits = findMatchRanges(turkish, 'cat')
    expect(hits).toEqual([{ start: 1, end: 4 }])
    expect(turkish.slice(hits[0]!.start, hits[0]!.end)).toBe('cat')
  })

  it('closes ImageBitmap replies that arrive after a worker call is aborted', async () => {
    const listeners = new Map<string, Set<(event: unknown) => void>>()
    const fakeWorker = {
      postMessage: vi.fn(),
      terminate: vi.fn(),
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        const set = listeners.get(type) ?? new Set()
        set.add(fn)
        listeners.set(type, set)
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners.get(type)?.delete(fn)
      }
    } as unknown as Worker

    class FakeImageBitmap {
      close = vi.fn()
    }
    const prevBitmap = globalThis.ImageBitmap
    globalThis.ImageBitmap = FakeImageBitmap as unknown as typeof ImageBitmap
    try {
      const client = createWorkerClient<{ paint: (n: number) => { bitmap: ImageBitmap } }>(fakeWorker)
      const controller = new AbortController()
      const promise = client.call('paint', 0, { signal: controller.signal })
      controller.abort()
      await expect(promise).rejects.toThrow(/Aborted/)

      const bitmap = new FakeImageBitmap()
      for (const fn of listeners.get('message') ?? []) {
        fn({ data: { kind: 'ok', id: 1, value: { bitmap } } })
      }
      expect(bitmap.close).toHaveBeenCalledTimes(1)
      client.dispose()
    } finally {
      globalThis.ImageBitmap = prevBitmap
    }
  })
})

describe('DocumentViewer, FilesPanel and BotFilePane integration', () => {
  let root: Root
  let host: HTMLElement
  const initialApp = useAppStore.getState()
  const initialFiles = useFileWorkspaceStore.getState()
  let readFile: ReturnType<typeof vi.fn>
  let readAsset: ReturnType<typeof vi.fn>
  let assetStamp: ReturnType<typeof vi.fn>

  beforeEach(() => {
    useAppStore.setState({ openedSurfaceKinds: ['files'], mainView: 'files' })
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    readFile = vi.fn(async () => 'plain text')
    readAsset = vi.fn(async (filePath: string) => ({
      data: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]),
      mimeType: filePath.endsWith('.pdf') ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: 8,
      mtimeMs: 100
    }))
    assetStamp = vi.fn(async () => ({ size: 8, mtimeMs: 100 }))
    URL.createObjectURL = vi.fn(() => 'blob:unexpected')
    URL.revokeObjectURL = vi.fn()
    ;(window as unknown as { mousse: unknown }).mousse = {
      app: { getFilesRoot: async () => '/repo' },
      fs: {
        readFile,
        readFileInWorkspace: async () => ({ content: 'plain text', workspaceRoot: '/repo' }),
        writeFile: async () => undefined,
        readAsset,
        assetStamp
      },
      localFiles: {
        showInFolder: vi.fn(async () => undefined),
        open: vi.fn(async () => 'file')
      },
      threads: { select: async () => undefined }
    }
    window.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    useAppStore.setState(initialApp, true)
    useFileWorkspaceStore.setState(initialFiles, true)
  })

  const flush = async () => {
    for (let i = 0; i < 3; i++) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    }
  }

  it.each([
    ['.open-pdf', 'pdf', 'notes/report.pdf'],
    ['.open-docx', 'docx', 'docs/spec.docx'],
    ['.open-xlsx', 'xlsx', 'data/budget.xlsx'],
    ['.open-pptx', 'pptx', 'slides/deck.pptx']
  ])('FilesPanel opens %s through readAsset and mounts the %s viewer without an iframe or blob URL', async (selector, expectedKind, expectedPath) => {
    await act(async () => root.render(createElement(FilesPanel, { showing: true })))
    await act(async () => host.querySelector<HTMLButtonElement>(selector)!.click())
    await flush()

    expect(readAsset).toHaveBeenCalledTimes(1)
    expect(readFile).not.toHaveBeenCalled()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(host.querySelector('iframe')).toBeNull()

    const viewer = host.querySelector<HTMLElement>('[data-testid="mock-doc-engine"]')
    expect(viewer).not.toBeNull()
    expect(viewer!.dataset.kind).toBe(expectedKind)
    expect(viewer!.dataset.path).toBe(expectedPath)
    expect(viewer!.dataset.bytes).toBe('8')
  })

  it('BotFilePane opens PDF and Office files through readAsset instead of dumping raw bytes as text', async () => {
    const pdfPath = 'C:\\Users\\me\\.mousse\\bots\\files\\inbox\\varaha-stotram\\Bhu-Varaha-Stotram.pdf'
    await act(async () => root.render(createElement(BotFilePane, { botId: 'inbox', path: pdfPath, onClose: () => {} })))
    await flush()

    expect(readAsset).toHaveBeenCalledWith('Bhu-Varaha-Stotram.pdf', undefined, null, 'C:\\Users\\me\\.mousse\\bots\\files\\inbox\\varaha-stotram')
    expect(readFile).not.toHaveBeenCalled()
    expect(host.textContent).not.toContain('%PDF-1.4')

    const pdfViewer = host.querySelector<HTMLElement>('[data-testid="mock-doc-engine"]')
    expect(pdfViewer?.dataset.kind).toBe('pdf')
    expect(pdfViewer?.dataset.compact).toBe('true')
    expect(host.querySelector('.bot-file-body.is-document')).not.toBeNull()

    const docxPath = 'C:\\Users\\me\\.mousse\\bots\\files\\inbox\\plan.docx'
    await act(async () => root.render(createElement(BotFilePane, { botId: 'inbox', path: docxPath, onClose: () => {} })))
    await flush()

    const docxViewer = host.querySelector<HTMLElement>('[data-testid="mock-doc-engine"]')
    expect(docxViewer?.dataset.kind).toBe('docx')
  })

  it('BotFilePane refuses unknown binary files instead of dumping NUL bytes as a code block', async () => {
    readFile.mockResolvedValueOnce('PK\x03\x04\x00binary-junk')
    const binPath = 'C:\\Users\\me\\.mousse\\bots\\files\\inbox\\archive.bin'
    await act(async () => root.render(createElement(BotFilePane, { botId: 'inbox', path: binPath, onClose: () => {} })))
    await flush()

    expect(readFile).toHaveBeenCalledTimes(1)
    expect(host.querySelector('.bot-file-body')?.textContent).toContain("Binary files can't be previewed here.")
    expect(host.querySelector('pre')).toBeNull()
  })

  it('DocumentViewer rejects oversized Office documents before spawning a worker', async () => {
    const oversized = { byteLength: MAX_OFFICE_PREVIEW_BYTES + 1 } as Uint8Array
    await act(async () => root.render(createElement(DocumentViewer, { kind: 'docx', path: 'huge.docx', data: oversized })))
    await flush()

    expect(host.textContent).toContain('50 MB')
    expect(host.querySelector('[data-testid="mock-doc-engine"]')).toBeNull()
  })
})
