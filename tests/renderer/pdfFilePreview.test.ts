// @vitest-environment jsdom
/**
 * A PDF's first-page preview in a bot chat (filePreviewCache.ts, `drawPdfPreview`): it lets PDF.js's worker go even
 * when the file can't be opened (damaged, locked by a password), and reads fonts with the app's packaged character maps
 * as the Files pane's viewer does, so a Japanese or Chinese page is not drawn (and kept) with the wrong letters.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const pdf = vi.hoisted(() => ({ getDocument: vi.fn(), destroy: vi.fn(async () => undefined) }))
vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: 'worker.mjs' }, getDocument: pdf.getDocument }))

const { drawPdfPreview } = await import('../../src/renderer/components/bots/filePreviewCache')

beforeEach(() => {
  pdf.getDocument.mockReset()
  pdf.destroy.mockClear()
  ;(window as unknown as { mousse: unknown }).mousse = { fs: { readAsset: vi.fn(async () => ({ data: new Uint8Array([0x25, 0x50, 0x44, 0x46]), mimeType: 'application/pdf', size: 4 })) } }
})

describe('a PDF\'s first page', () => {
  it('lets the PDF reader go when the file can\'t be opened', async () => {
    const failure = Object.assign(new Error('No password given'), { name: 'PasswordException' })
    pdf.getDocument.mockReturnValue({ promise: Promise.reject(failure), destroy: pdf.destroy })
    await expect(drawPdfPreview('/home/me/.mousse/profiles/p1/bots/files/trip/locked.pdf')).rejects.toBe(failure)
    expect(pdf.destroy).toHaveBeenCalledTimes(1)
  })

  it('reads its fonts with the packaged character maps', async () => {
    pdf.getDocument.mockReturnValue({ promise: Promise.reject(new Error('stop here')), destroy: pdf.destroy })
    await drawPdfPreview('/home/me/.mousse/profiles/p1/bots/files/trip/japan.pdf').catch(() => undefined)
    expect(pdf.getDocument).toHaveBeenCalledWith(expect.objectContaining({ cMapUrl: new URL('./pdfjs/cmaps/', window.location.href).href, cMapPacked: true }))
  })
})
