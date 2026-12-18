// The steer-image hook every runtime calls right before it sends a steer's images (`AdapterHost.prepareImages`).
// The runtimes' own send paths are covered where their fixtures live: tests/harness/acpSession.test.ts and
// tests/harness/cursorDriver.test.ts ("prepared by the host").
import { describe, expect, it, vi } from 'vitest'
import { prepareSteerImages } from '../../src/mms/harness/steerImages'
import type { ChatImageAttachment } from '../../src/shared/types'

const shot = (): ChatImageAttachment[] => [{ name: 'shot.png', mimeType: 'image/png', data: 'AAAA' }]

describe('prepareSteerImages', () => {
  it('falls back to the originals when prepare rejects, so the steer still goes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const images = shot()
    expect(await prepareSteerImages(() => Promise.reject(new Error('decoder gone')), images)).toBe(images)
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
  })
})
