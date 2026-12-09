// The steer-image hook every runtime calls right before it sends a steer's images (`AdapterHost.prepareImages`).
// The runtimes' own send paths are covered where their fixtures live: tests/harness/acpSession.test.ts and
// tests/harness/cursorDriver.test.ts ("prepared by the host").
import { describe, expect, it, vi } from 'vitest'
import { prepareSteerImages, sendWithPreparedImages } from '../../src/mms/harness/steerImages'
import type { ChatImageAttachment } from '../../src/shared/types'

const shot = (): ChatImageAttachment[] => [{ name: 'shot.png', mimeType: 'image/png', data: 'AAAA' }]
const small = async (images: readonly ChatImageAttachment[]) => images.map((image) => ({ ...image, mimeType: 'image/jpeg', data: 'SMALL' }))

describe('prepareSteerImages', () => {
  // Inputs: prepare absent / present / rejecting; images empty / present.
  it('returns the same array when there is no prepare', async () => {
    const images = shot()
    expect(await prepareSteerImages(undefined, images)).toBe(images)
  })

  it('does not call prepare when there are no images', async () => {
    const prepare = vi.fn(small)
    const images: ChatImageAttachment[] = []
    expect(await prepareSteerImages(prepare, images)).toBe(images)
    expect(prepare).not.toHaveBeenCalled()
  })

  it('returns the prepared images and leaves the originals untouched', async () => {
    const images = shot()
    expect(await prepareSteerImages(vi.fn(small), images)).toEqual([{ name: 'shot.png', mimeType: 'image/jpeg', data: 'SMALL' }])
    expect(images).toEqual(shot())
  })

  it('falls back to the originals when prepare rejects, so the steer still goes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const images = shot()
    expect(await prepareSteerImages(() => Promise.reject(new Error('decoder gone')), images)).toBe(images)
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })
})

describe('sendWithPreparedImages', () => {
  it('sends at once, in the same tick, when there is nothing to prepare', () => {
    const send = vi.fn(async (images: readonly ChatImageAttachment[]) => images.length)
    void sendWithPreparedImages(undefined, shot(), send)
    void sendWithPreparedImages(vi.fn(small), [], send)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('sends the prepared images when there is a prepare', async () => {
    const send = vi.fn(async (images: readonly ChatImageAttachment[]) => images.map((image) => image.data))
    expect(await sendWithPreparedImages(vi.fn(small), shot(), send)).toEqual(['SMALL'])
  })
})
