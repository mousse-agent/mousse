import { createHash } from 'node:crypto'
import type { Message } from '../../shared/transcript'
import { IMAGE_MAX_DATA_CHARS } from '../../shared/imageLimits'
import { piProviderIdOf } from '../../shared/providerInstances'
import type { HarnessDriverKind } from '../../shared/harness/types'
import type { ChatImageAttachment } from '../../shared/types'
import { fitImageForDelivery } from '../pictures/pictureCodec'

/**
 * Images sized for the model they go to. The originals stay as they are on disk and in the chat; only the copy sent
 * on the wire is drawn smaller (or re-encoded) to what the provider reads well.
 */

export interface ImageDeliveryProfile {
  maxEdgePx: number
  maxBase64Chars: number
  allowWebp: boolean
}

export interface ImageDeliveryTarget {
  driver: HarnessDriverKind
  instanceId: string
  model: string
  /** Number of images already in the conversation transcript (before this turn's images). */
  priorImageCount?: number
  /** Number of images being sent in this batch. */
  incomingImageCount?: number
  /** True for one-shot requests (titles, drafts) which need smaller images. */
  oneShot?: boolean
}

const LEGACY_CLAUDE = /claude-3|(?:^|[^0-9])(?:3[-.]|4[-.][0-6](?![0-9]))|claude-(?:opus|sonnet|haiku)-4(?:-20\d{2}|$)/

export function resolveImageDeliveryProfile(target: ImageDeliveryTarget): ImageDeliveryProfile {
  const piProvider = target.driver === 'pi' ? piProviderIdOf(target.instanceId) : undefined
  const isLocalServer = Boolean(piProvider && piProvider.startsWith('local-'))
  const isBedrock = piProvider === 'amazon-bedrock'
  const modelLower = (target.model || '').toLowerCase()
  const isClaude =
    target.driver === 'claude' ||
    piProvider === 'anthropic' ||
    (isBedrock && modelLower.includes('claude')) ||
    (piProvider === 'google-vertex' && modelLower.includes('claude'))
  const isOpenAi =
    target.driver === 'codex' ||
    piProvider === 'openai' ||
    piProvider === 'openai-codex' ||
    piProvider === 'azure-openai-responses' ||
    piProvider === 'azure-openai'
  const isGemini =
    target.driver === 'antigravity' ||
    piProvider === 'google' ||
    piProvider === 'google-gemini-cli' ||
    (piProvider === 'google-vertex' && !isClaude)

  let maxEdgePx: number
  if (target.oneShot) maxEdgePx = 1024
  else if (isLocalServer) maxEdgePx = 1568
  else if (isClaude) {
    maxEdgePx = LEGACY_CLAUDE.test(modelLower) ? 1568 : 2576
    if ((target.priorImageCount ?? 0) + (target.incomingImageCount ?? 0) > 20) maxEdgePx = Math.min(maxEdgePx, 2000)
    if (isBedrock) maxEdgePx = Math.min(maxEdgePx, 2000)
  } else if (isGemini) maxEdgePx = 2576
  else if (isOpenAi) maxEdgePx = 2048
  else maxEdgePx = 2048

  return {
    maxEdgePx,
    maxBase64Chars: isBedrock ? 5 * 1024 * 1024 : IMAGE_MAX_DATA_CHARS,
    allowWebp: !isLocalServer,
  }
}

export function countTranscriptImages(messages: readonly Message[] | undefined): number {
  if (!Array.isArray(messages)) return 0
  let count = 0
  for (const message of messages) {
    const content = (message as { content?: unknown } | undefined)?.content
    if (!Array.isArray(content)) continue
    for (const block of content) if (block && (block as { type?: unknown }).type === 'image') count++
  }
  return count
}

/** Counts images in prior transcript turns, excluding the trailing user message so current-turn images are not double-counted. */
export function countPriorTranscriptImages(messages: readonly Message[] | undefined): number {
  if (!Array.isArray(messages) || messages.length === 0) return 0
  const last = messages[messages.length - 1] as { role?: unknown } | undefined
  return countTranscriptImages(last?.role === 'user' ? messages.slice(0, -1) : messages)
}

interface CacheEntry {
  image: Omit<ChatImageAttachment, 'name'> | null
  size: number
}

/** Fitted images by source hash and profile, least recently used dropped first; identical work in flight is shared. */
export class ImageDeliveryCache {
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly entries = new Map<string, CacheEntry>()
  private readonly inFlight = new Map<string, Promise<CacheEntry>>()
  private bytes = 0

  constructor(options?: { maxEntries?: number; maxBytes?: number }) {
    this.maxEntries = options?.maxEntries ?? 64
    this.maxBytes = options?.maxBytes ?? 32 * 1024 * 1024
  }

  get size(): number {
    return this.entries.size
  }

  /** @internal */
  async getOrCompute(key: string, compute: () => Promise<CacheEntry>): Promise<CacheEntry> {
    const hit = this.entries.get(key)
    if (hit) {
      this.entries.delete(key)
      this.entries.set(key, hit)
      return hit
    }
    const pending = this.inFlight.get(key)
    if (pending) return pending
    const work = compute().then(
      (entry) => {
        this.inFlight.delete(key)
        this.store(key, entry)
        return entry
      },
      (error: unknown) => {
        this.inFlight.delete(key)
        throw error
      }
    )
    this.inFlight.set(key, work)
    return work
  }

  private store(key: string, entry: CacheEntry): void {
    if (entry.size > this.maxBytes) return
    this.entries.set(key, entry)
    this.bytes += entry.size
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value as string
      this.bytes -= this.entries.get(oldest)!.size
      this.entries.delete(oldest)
    }
  }
}

const EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }

function renamed(name: string, from: string, to: string): string {
  if (from.toLowerCase() === to) return name
  const ext = EXTENSIONS[to]
  if (!ext) return name
  const dot = name.lastIndexOf('.')
  return dot > 0 ? `${name.slice(0, dot)}.${ext}` : `${name}.${ext}`
}

async function fitOne(image: ChatImageAttachment, profile: ImageDeliveryProfile): Promise<CacheEntry> {
  const fitted = await fitImageForDelivery(Buffer.from(image.data, 'base64'), image.mimeType, profile)
  if (!fitted) return { image: null, size: 0 }
  const data = fitted.data.toString('base64')
  return { image: { data, mimeType: fitted.mimeType }, size: data.length }
}

export async function prepareImagesForDelivery(
  images: readonly ChatImageAttachment[],
  target: ImageDeliveryTarget,
  cache?: ImageDeliveryCache
): Promise<ChatImageAttachment[]> {
  if (images.length === 0) return []
  const profile = resolveImageDeliveryProfile({ ...target, incomingImageCount: target.incomingImageCount ?? images.length })
  const profileKey = `${profile.maxEdgePx}:${profile.maxBase64Chars}:${profile.allowWebp ? 1 : 0}`
  const local = new Map<string, Promise<CacheEntry>>()
  return Promise.all(
    images.map(async (image) => {
      const key = `${createHash('sha256').update(image.data).update('\0').update(image.mimeType.toLowerCase()).digest('hex')}:${profileKey}`
      let work = local.get(key)
      if (!work) {
        work = cache ? cache.getOrCompute(key, () => fitOne(image, profile)) : fitOne(image, profile)
        local.set(key, work)
      }
      const entry = await work
      if (!entry.image) return image
      return { name: renamed(image.name, image.mimeType, entry.image.mimeType), mimeType: entry.image.mimeType, data: entry.image.data }
    })
  )
}
