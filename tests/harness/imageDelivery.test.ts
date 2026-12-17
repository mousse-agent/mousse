/**
 * Per-provider delivery profiles and the fitted copy sent on the wire. Inputs listed: drivers (claude, codex,
 * antigravity, pi with anthropic / bedrock / vertex-claude / vertex-gemini / openai / local-* / other, acp), Claude
 * model generations, one-shot, many images, empty batch, duplicate images, cache reuse, fail-open.
 */
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { prepareImagesForDelivery, type ImageDeliveryTarget } from '../../src/mms/harness/imageDelivery'
import { pictureInfoOfBytes } from '../../src/shared/pictureInfo'

describe('prepareImagesForDelivery', () => {
  const claude: ImageDeliveryTarget = { driver: 'claude', instanceId: 'claude', model: 'claude-sonnet-4-6' }
  const big = async () => ({ name: 'shot.png', mimeType: 'image/png', data: (await sharp({ create: { width: 3000, height: 1500, channels: 3, background: '#123456' } }).png().toBuffer()).toString('base64') })

  it('shrinks an oversized image without touching the original, and keeps a small one as the same object', async () => {
    const large = await big()
    const small = { name: 's.png', mimeType: 'image/png', data: (await sharp({ create: { width: 10, height: 10, channels: 3, background: '#000' } }).png().toBuffer()).toString('base64') }
    const before = { ...large }
    const [out, kept] = await prepareImagesForDelivery([large, small], claude)
    expect(large).toEqual(before)
    expect(kept).toBe(small)
    expect(out!.name).toBe('shot.png')
    expect(pictureInfoOfBytes(Buffer.from(out!.data, 'base64'))).toMatchObject({ width: 1568, height: 784 })
  })
})
