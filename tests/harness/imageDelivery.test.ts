/**
 * Per-provider delivery profiles and the fitted copy sent on the wire. Inputs listed: drivers (claude, codex,
 * antigravity, pi with anthropic / bedrock / vertex-claude / vertex-gemini / openai / local-* / other, acp), Claude
 * model generations, one-shot, many images, empty batch, duplicate images, cache reuse, fail-open.
 */
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import {
  countPriorTranscriptImages,
  countTranscriptImages,
  ImageDeliveryCache,
  prepareImagesForDelivery,
  resolveImageDeliveryProfile,
  type ImageDeliveryTarget,
} from '../../src/mms/harness/imageDelivery'
import { IMAGE_MAX_DATA_CHARS } from '../../src/shared/imageLimits'
import { pictureInfoOfBytes } from '../../src/shared/pictureInfo'

const pi = (provider: string, model: string): ImageDeliveryTarget => ({ driver: 'pi', instanceId: `pi:${provider}`, model })

describe('resolveImageDeliveryProfile', () => {
  const rows: Array<[string, ImageDeliveryTarget, number, number, boolean]> = [
    ['claude new', { driver: 'claude', instanceId: 'claude', model: 'claude-opus-4-8' }, 2576, IMAGE_MAX_DATA_CHARS, true],
    ['claude alias', { driver: 'claude', instanceId: 'claude', model: 'opus' }, 2576, IMAGE_MAX_DATA_CHARS, true],
    ['claude 4.6', { driver: 'claude', instanceId: 'claude', model: 'claude-sonnet-4-6' }, 1568, IMAGE_MAX_DATA_CHARS, true],
    ['claude 4.5 dated', { driver: 'claude', instanceId: 'claude', model: 'claude-haiku-4-5-20251001' }, 1568, IMAGE_MAX_DATA_CHARS, true],
    ['claude 4.1 dated', { driver: 'claude', instanceId: 'claude', model: 'claude-opus-4-1-20250805' }, 1568, IMAGE_MAX_DATA_CHARS, true],
    ['claude 4.0 dated', { driver: 'claude', instanceId: 'claude', model: 'claude-sonnet-4-20250514' }, 1568, IMAGE_MAX_DATA_CHARS, true],
    ['claude 3', { driver: 'claude', instanceId: 'claude', model: 'claude-3-5-sonnet' }, 1568, IMAGE_MAX_DATA_CHARS, true],
    ['claude 5', { driver: 'claude', instanceId: 'claude', model: 'claude-fable-5-2' }, 2576, IMAGE_MAX_DATA_CHARS, true],
    ['pi anthropic', pi('anthropic', 'claude-opus-4-7'), 2576, IMAGE_MAX_DATA_CHARS, true],
    ['bedrock claude', pi('amazon-bedrock', 'anthropic.claude-opus-4-8'), 2000, 5 * 1024 * 1024, true],
    ['vertex claude', pi('google-vertex', 'claude-opus-4-8'), 2576, IMAGE_MAX_DATA_CHARS, true],
    ['vertex gemini', pi('google-vertex', 'gemini-3-pro'), 2576, IMAGE_MAX_DATA_CHARS, true],
    ['antigravity', { driver: 'antigravity', instanceId: 'antigravity', model: 'gemini' }, 2576, IMAGE_MAX_DATA_CHARS, true],
    ['codex', { driver: 'codex', instanceId: 'codex', model: 'gpt-5' }, 2048, IMAGE_MAX_DATA_CHARS, true],
    ['pi openai', pi('openai', 'gpt-5'), 2048, IMAGE_MAX_DATA_CHARS, true],
    ['local server', pi('local-ollama', 'llava'), 1568, IMAGE_MAX_DATA_CHARS, false],
    ['other pi', pi('mistral', 'pixtral'), 2048, IMAGE_MAX_DATA_CHARS, true],
    ['acp', { driver: 'acp', instanceId: 'acp:x', model: 'm' } as ImageDeliveryTarget, 2048, IMAGE_MAX_DATA_CHARS, true],
  ]
  it.each(rows)('%s', (_label, target, edge, chars, webp) => {
    expect(resolveImageDeliveryProfile(target)).toEqual({ maxEdgePx: edge, maxBase64Chars: chars, allowWebp: webp })
  })

  it('one-shot requests use 1024 whatever the provider', () => {
    expect(resolveImageDeliveryProfile({ driver: 'claude', instanceId: 'claude', model: 'opus', oneShot: true }).maxEdgePx).toBe(1024)
    expect(resolveImageDeliveryProfile({ ...pi('local-x', 'm'), oneShot: true }).maxEdgePx).toBe(1024)
  })

  it('Claude with more than 20 images clamps to 2000', () => {
    const base = { driver: 'claude' as const, instanceId: 'claude', model: 'opus' }
    expect(resolveImageDeliveryProfile({ ...base, priorImageCount: 18, incomingImageCount: 2 }).maxEdgePx).toBe(2576)
    expect(resolveImageDeliveryProfile({ ...base, priorImageCount: 18, incomingImageCount: 3 }).maxEdgePx).toBe(2000)
    expect(resolveImageDeliveryProfile({ ...pi('openai', 'gpt-5'), priorImageCount: 50 }).maxEdgePx).toBe(2048)
  })
})

describe('countTranscriptImages', () => {
  it('counts image blocks and ignores string content', () => {
    const messages = [
      { role: 'user', content: 'hi', timestamp: 0 },
      { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'image', data: '', mimeType: 'image/png' }], timestamp: 0 },
      { role: 'toolResult', content: [{ type: 'image', data: '', mimeType: 'image/png' }, { type: 'image', data: '', mimeType: 'image/png' }] },
    ] as never
    expect(countTranscriptImages(messages)).toBe(3)
    expect(countTranscriptImages(undefined)).toBe(0)
  })

  it('countPriorTranscriptImages excludes trailing user message images', () => {
    const messages = [
      { role: 'user', content: [{ type: 'image', data: '', mimeType: 'image/png' }], timestamp: 0 },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: 1 },
      { role: 'user', content: [{ type: 'image', data: '', mimeType: 'image/png' }, { type: 'image', data: '', mimeType: 'image/png' }], timestamp: 2 },
    ] as never
    expect(countPriorTranscriptImages(messages)).toBe(1)
    expect(countPriorTranscriptImages(undefined)).toBe(0)
  })
})

describe('prepareImagesForDelivery', () => {
  const claude: ImageDeliveryTarget = { driver: 'claude', instanceId: 'claude', model: 'claude-sonnet-4-6' }
  const big = async () => ({ name: 'shot.png', mimeType: 'image/png', data: (await sharp({ create: { width: 3000, height: 1500, channels: 3, background: '#123456' } }).png().toBuffer()).toString('base64') })

  it('returns [] for no images', async () => {
    expect(await prepareImagesForDelivery([], claude)).toEqual([])
  })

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

  it('renames the extension when the format changes', async () => {
    const webp = { name: 'pic.webp', mimeType: 'image/webp', data: (await sharp({ create: { width: 20, height: 20, channels: 4, background: '#0000' } }).webp().toBuffer()).toString('base64') }
    const [out] = await prepareImagesForDelivery([webp], pi('local-llama', 'm'))
    expect(out).toMatchObject({ name: 'pic.png', mimeType: 'image/png' })
  })

  it('keeps an unreadable image as it is', async () => {
    const bad = { name: 'x.png', mimeType: 'image/png', data: Buffer.from('nope').toString('base64') }
    expect((await prepareImagesForDelivery([bad], claude))[0]).toBe(bad)
  })

  it('reuses the cache and shares concurrent work for identical images', async () => {
    const cache = new ImageDeliveryCache()
    const large = await big()
    const [a, b] = await Promise.all([prepareImagesForDelivery([large], claude, cache), prepareImagesForDelivery([{ ...large, name: 'other.png' }], claude, cache)])
    expect(cache.size).toBe(1)
    expect(a[0]!.data).toBe(b[0]!.data)
    expect(b[0]!.name).toBe('other.png')
    await prepareImagesForDelivery([large], { ...claude, oneShot: true }, cache)
    expect(cache.size).toBe(2)
  })

  it('evicts least recently used entries past maxEntries', async () => {
    const cache = new ImageDeliveryCache({ maxEntries: 1 })
    const large = await big()
    await prepareImagesForDelivery([large], claude, cache)
    await prepareImagesForDelivery([large], { ...claude, oneShot: true }, cache)
    expect(cache.size).toBe(1)
  })
})
