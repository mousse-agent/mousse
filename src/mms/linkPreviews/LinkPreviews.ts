import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { asLinkPreview, type LinkPreview, previewLinkOf } from '../../shared/linkPreview'
import { readLinkPreview } from './readLinkPreview'

/**
 * The previews of links people send, each read once from its site by this computer's service and kept here, so a window
 * or a phone never asks the site itself, and a chat opened again shows them without asking. The only caller of
 * `readLinkPreview`. A preview is of a public post and is kept by its address alone: nothing here says which chat has
 * the link. The least recently shown go past `KEPT`; one not shown for `UNUSED_MS` goes too.
 */

export const LINK_PREVIEWS_KEPT = 500
const UNUSED_MS = 90 * 24 * 3_600_000
/** How long "no preview" is answered from memory before the site is asked again. */
export const LINK_PREVIEW_NONE_MS = 10 * 60_000
/** The longest one link is read for, its pages and picture together. */
const READ_MS = 20_000
/** Links read at once; the rest wait. */
const READS = 3
/** Links waiting at once; more are answered with no preview. */
const WAITING = 60

export interface LinkPreviewsOptions {
  /** `<profileHome>/link-previews`. */
  folder: string
  read?: (address: string, signal: AbortSignal) => Promise<LinkPreview | null>
  now?: () => number
  kept?: number
}

export class LinkPreviews {
  private readonly reading = new Map<string, Promise<LinkPreview | null>>()
  private readonly none = new Map<string, number>()
  private readonly waiting: Array<() => void> = []
  private active = 0

  constructor(private readonly options: LinkPreviewsOptions) {}

  private now(): number {
    return (this.options.now ?? Date.now)()
  }

  /** The preview of `url`; null when it is no link that shows one, or the site gives none. Never throws. */
  async get(url: string): Promise<LinkPreview | null> {
    const address = previewLinkOf(url)?.address
    if (!address) return null
    let work = this.reading.get(address)
    if (!work) {
      work = this.load(address).catch(() => null).finally(() => this.reading.delete(address))
      this.reading.set(address, work)
    }
    return work
  }

  private async load(address: string): Promise<LinkPreview | null> {
    const path = join(this.options.folder, `${createHash('sha256').update(address).digest('hex').slice(0, 40)}.json`)
    const kept = await readFile(path, 'utf8').then((text) => asLinkPreview(JSON.parse(text)), () => null)
    if (kept) {
      const at = this.now() / 1000
      void utimes(path, at, at).catch(() => undefined)
      return kept
    }
    const failed = this.none.get(address)
    if (failed !== undefined && this.now() - failed < LINK_PREVIEW_NONE_MS) return null
    this.none.delete(address)
    if (this.waiting.length >= WAITING) return null
    if (this.active >= READS) await new Promise<void>((resolve) => this.waiting.push(resolve))
    this.active++
    try {
      const preview = await (this.options.read ?? readLinkPreview)(address, AbortSignal.timeout(READ_MS)).catch(() => null)
      if (!preview) {
        this.none.set(address, this.now())
        if (this.none.size > LINK_PREVIEWS_KEPT) this.none.delete(this.none.keys().next().value!)
        return null
      }
      await this.keep(path, preview).catch(() => undefined)
      return preview
    } finally {
      this.active--
      this.waiting.shift()?.()
    }
  }

  private async keep(path: string, preview: LinkPreview): Promise<void> {
    const { folder } = this.options
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const temp = join(folder, `.tmp-${randomUUID()}`)
    await writeFile(temp, JSON.stringify(preview), { mode: 0o600 })
    await rename(temp, path)
    const files = await Promise.all((await readdir(folder)).filter((name) => name.endsWith('.json')).map(async (name) => {
      const file = join(folder, name)
      return { file, used: (await stat(file).catch(() => undefined))?.mtimeMs ?? 0 }
    }))
    files.sort((a, b) => b.used - a.used)
    const oldest = this.now() - UNUSED_MS
    for (const [at, { file, used }] of files.entries()) {
      if (file !== path && (at >= (this.options.kept ?? LINK_PREVIEWS_KEPT) || used < oldest)) await rm(file, { force: true }).catch(() => undefined)
    }
  }
}
