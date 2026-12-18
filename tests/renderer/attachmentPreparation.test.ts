// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { fitImages, type ImageCodec, type ImageFitLimits } from '../../src/renderer/lib/imageFit'
import { AttachmentPreparation, preparedSend, type PreparableFile } from '../../src/renderer/lib/attachmentPreparation'

/**
 * Attached images are fitted to what one message carries as they are attached. Inputs: an image already within its
 * share (sent byte for byte), a type providers don't take (BMP), one too large for its share, one with see-through
 * pixels, one that can't be decoded (HEIC), one whose share shrinks when another image is attached, and the same
 * on a thread of another computer (which takes no image as a file).
 */

const LIMITS: ImageFitLimits = { perImage: 4000, total: 6000, maxImages: 16, maxEdge: 8000 }

/** Decodes the files named in `images` at their size; any other is undecodable. Encoding writes about w×h×quality/8 bytes. */
function codec(images: Record<string, { width: number; height: number; alpha?: boolean; damaged?: boolean }>): ImageCodec & { decodes: number } {
  const state = {
    decodes: 0,
    size: async (file: Blob) => images[(file as File).name] ?? null,
    decode: async (file: Blob) => {
      const known = images[(file as File).name]
      if (!known || known.damaged) return null
      state.decodes += 1
      return {
        width: known.width,
        height: known.height,
        hasAlpha: known.alpha === true,
        encode: async (width: number, height: number, type: string, quality: number) =>
          new Blob([new Uint8Array(Math.ceil((width * height * quality) / 8))], { type }),
        close: () => undefined
      }
    },
    verify: async (file: Blob) => {
      const known = images[(file as File).name]
      return known !== undefined && known.damaged !== true
    }
  }
  return state
}

const file = (name: string, bytes: number, type: string) => new File([new Uint8Array(bytes).fill(7)], name, { type })
const attached = (id: string, f: File): PreparableFile => ({ id, file: f })

describe('preparing attachments as they are attached', () => {
  const setup = (images: Parameters<typeof codec>[0]) => {
    const fake = codec(images)
    const fit = vi.fn((entries: ReadonlyArray<{ id: string; file: File }>, cache: Parameters<typeof fitImages>[3]) => fitImages(entries, fake, LIMITS, cache))
    const preparation = new AttachmentPreparation(fit)
    const settled = () => vi.waitFor(() => expect(preparation.getSnapshot().fitting).toBe(false))
    return { fake, fit, preparation, settled }
  }

  it('sends every inline image with its file too, so it can still be opened after a compaction; a remote thread gets none', async () => {
    const { preparation, settled } = setup({ 'small.png': { width: 40, height: 40 } })
    const files = [attached('s', file('small.png', 900, 'image/png'))]
    preparation.update(files, false)
    await settled()
    const sent = preparedSend(files, preparation.getSnapshot())!
    expect(sent.images.map((image) => image.name)).toEqual(['small.png'])
    expect(sent.files.map((entry) => [entry.label ?? entry.file.name, entry.asPath === true])).toEqual([['small.png', false], ['small.png', true]])

    const remote = setup({ 'small.png': { width: 40, height: 40 } })
    remote.preparation.update(files, true)
    await remote.settled()
    expect(preparedSend(files, remote.preparation.getSnapshot())!.files.filter((entry) => entry.asPath)).toEqual([])
  })
})
