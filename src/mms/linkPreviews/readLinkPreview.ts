import { asLinkPreview, type LinkPreview, type LinkPreviewSite, LINK_PREVIEW_IMAGE_MAX_BYTES, previewLinkOf } from '../../shared/linkPreview'
import { thumbnail } from '../pictures/pictureCodec'
import { publicImageFetch, publicSiteRead } from '../net-public/publicImageFetch'

/**
 * Reads what a link's preview shows from the site's own public pages, as anyone who is not signed in sees them: no
 * cookies, no key, no sign-in, and Mousse says it is Mousse. Only the rebuilt address of the link is asked about
 * (`previewLinkOf`), and only the hosts below are ever connected to, redirects and pictures included.
 *
 * - YouTube: its public oEmbed answer; a video's length from the start of its page.
 * - Instagram: its public oEmbed answer, else the page's own tags.
 * - Facebook: the page's own tags.
 * - A share link (`/share/…`, `fb.watch`) is followed to the post it stands for, on the same site.
 */

const PAGE_HOSTS: Readonly<Record<LinkPreviewSite, readonly string[]>> = {
  youtube: ['www.youtube.com'],
  instagram: ['www.instagram.com'],
  facebook: ['www.facebook.com', 'm.facebook.com', 'web.facebook.com', 'fb.watch']
}
/** Where each site keeps its pictures: these names and those under them. */
const PICTURE_HOSTS: Readonly<Record<LinkPreviewSite, readonly string[]>> = {
  youtube: ['ytimg.com'],
  instagram: ['cdninstagram.com', 'fbcdn.net'],
  facebook: ['fbcdn.net']
}
const MAX_PAGE_BYTES = 1536 * 1024
const MAX_PICTURE_BYTES = 4 * 1024 * 1024
/** How a thumbnail is drawn, by width and WebP quality: the first whose bytes fit. A busy picture needs the later ones. */
const DRAWN = [[640, 78], [640, 60], [480, 60], [480, 45], [320, 60], [320, 40]] as const

export interface LinkPreviewSources {
  page: typeof publicSiteRead
  picture: typeof publicImageFetch
  draw: typeof thumbnail
}
const SOURCES: LinkPreviewSources = { page: publicSiteRead, picture: publicImageFetch, draw: thumbnail }

const NAMED: Readonly<Record<string, string>> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' }
const decoded = (value: string): string => value.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/gi, (whole, dec?: string, hex?: string, name?: string) => {
  if (name) return NAMED[name.toLowerCase()] ?? whole
  const code = dec ? Number(dec) : parseInt(hex!, 16)
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
})

/** The `og:` tags of a page's head, the first of each. */
export function pageTags(html: string): Record<string, string> {
  const tags: Record<string, string> = {}
  for (const [tag] of html.matchAll(/<meta\s[^>]{1,8192}>/gi)) {
    const name = /\sproperty=["']og:([a-z:_]{1,40})["']/i.exec(tag)?.[1]?.toLowerCase()
    const content = /\scontent=(?:"([^"]*)"|'([^']*)')/i.exec(tag)
    if (name && content && !(name in tags)) tags[name] = decoded(content[1] ?? content[2] ?? '')
  }
  return tags
}

/** The words of a page's tags: Facebook and Instagram put counts, the caption and the name into one title. */
export function wordsOfTags(site: LinkPreviewSite, tags: Record<string, string>): { title?: string; author?: string } {
  const title = tags.title?.trim() ?? ''
  if (site === 'instagram') {
    const said = /^(.{1,100}?) on Instagram: ["“]([\s\S]*?)["”]?$/.exec(title)
    return said ? { title: said[2]!.trim() || said[1]!, author: said[1]! } : { title }
  }
  // "1.6M views · 32K reactions | The caption | The page", the last part "Facebook" when the page is not named.
  // The counts come in the language of the place that asks.
  const parts = title.split(' | ').filter((part, at) => !(at === 0 && /^(?:[\d.,]+[KMB]? (?:views|reactions|likes)\b|\p{Nd}.* · \p{Nd})/iu.test(part)))
  const last = parts.length > 1 ? parts.pop()!.trim() : undefined
  const author = last && !/^facebook$/i.test(last) ? last : undefined
  return { title: tags.description?.trim() || parts.join(' | ').trim(), ...(author ? { author } : {}) }
}

/** Whether a page's own address is a part of the site (`/watch/`), not a post: Facebook's answer for a video that is gone. */
const isSitePart = (url = ''): boolean => /^https:\/\/[^/?]+(?:\/[^/?]*)?\/?$/.test(url)

/** `PT1H2M3S` in seconds. */
export function secondsOfLength(value: string): number | undefined {
  const parts = /^PT(?:(\d{1,3})H)?(?:(\d{1,4})M)?(?:(\d{1,6})S)?$/.exec(value)
  const seconds = parts ? Number(parts[1] ?? 0) * 3600 + Number(parts[2] ?? 0) * 60 + Number(parts[3] ?? 0) : 0
  return seconds || undefined
}

type Read = { title?: string; author?: string; seconds?: number; video: boolean; pictures: string[] }

const object = (text: string): Record<string, unknown> => {
  const value = JSON.parse(text) as unknown
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}
const word = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

/** The preview at `address`, one that `previewLinkOf` gave; null when the site shows none. Throws when it can't be asked. */
export async function readLinkPreview(address: string, signal: AbortSignal, sources: LinkPreviewSources = SOURCES): Promise<LinkPreview | null> {
  const link = previewLinkOf(address)
  if (!link || link.address !== address) return null
  const { site } = link
  const allow = (host: string) => PAGE_HOSTS[site].includes(host)
  const page = (url: string, accept: string, enough?: (text: string) => boolean) => sources.page(url, { allow, accept, maxBytes: MAX_PAGE_BYTES, signal, ...(enough ? { enough } : {}) })
  const headOf = (url: string) => page(url, 'text/html', (text) => /<\/head>/i.test(text))
  const answer = async (url: string) => object((await page(url, 'application/json')).text)

  const youtube = async (): Promise<Read> => {
    const id = /[\w-]{11}$/.exec(address)![0]
    const [told, seconds] = await Promise.all([
      answer(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(address)}`),
      // Only the page says how long it is. Without it the preview is whole all the same.
      page(`https://www.youtube.com/watch?v=${id}`, 'text/html', (text) => /itemprop="duration" content="[^"]+"/.test(text))
        .then(({ text }) => secondsOfLength(/itemprop="duration" content="([^"]+)"/.exec(text)?.[1] ?? ''), () => undefined)
    ])
    const still = (name: string) => `https://i.ytimg.com/vi/${id}/${name}.jpg`
    return {
      title: word(told.title), author: word(told.author_name), ...(seconds ? { seconds } : {}), video: true,
      pictures: [still(link.tall ? 'oar2' : 'hq720'), still('hqdefault')]
    }
  }

  const tagged = async (): Promise<Read> => {
    const { text } = await headOf(address)
    const tags = pageTags(text)
    if (isSitePart(tags.url)) return { video: false, pictures: [] }
    return { ...wordsOfTags(site, tags), video: link.tall || /^video/.test(tags.type ?? ''), pictures: tags.image ? [tags.image] : [] }
  }

  const instagram = async (): Promise<Read> => {
    // A share link names no post: the page it leads to does.
    const post = address.includes('/share/') ? previewLinkOf((await headOf(address)).url) : link
    if (!post || post.address.includes('/share/')) return { video: false, pictures: [] }
    const told = await answer(`https://www.instagram.com/api/v1/oembed/?url=${encodeURIComponent(post.address)}`).catch(() => undefined)
    const author = word(told?.author_name)
    if (!told || !author) return tagged()
    const picture = word(told.thumbnail_url)
    // A post without words is named by its author.
    return { title: word(told.title)?.trim() || author, author, video: !post.address.includes('/p/'), pictures: picture ? [picture] : [] }
  }

  const read = await (site === 'youtube' ? youtube() : site === 'instagram' ? instagram() : tagged())
  // A page that only says "Log in" or names the site itself describes no post.
  if (!read.title || /^(?:facebook|instagram|log in\b.*|log into facebook.*)$/i.test(read.title.trim())) return null
  const image = await pictureOf(site, read.pictures, signal, sources)
  return asLinkPreview({ site, ...read, ...(image ? { image } : {}) })
}

/** The first of `pictures` that can be read, drawn small enough; undefined when none can: the preview then shows its words. */
async function pictureOf(site: LinkPreviewSite, pictures: string[], signal: AbortSignal, sources: LinkPreviewSources): Promise<LinkPreview['image']> {
  const allow = (host: string) => PICTURE_HOSTS[site].some((name) => host === name || host.endsWith(`.${name}`))
  for (const address of pictures) {
    try {
      const { bytes } = await sources.picture(address, { allow, avif: true, maxBytes: MAX_PICTURE_BYTES, signal })
      for (const [width, quality] of DRAWN) {
        const drawn = await sources.draw(bytes, width, quality)
        if (drawn && drawn.data.length <= LINK_PREVIEW_IMAGE_MAX_BYTES) return { mime: 'image/webp', width: drawn.width, height: drawn.height, data: drawn.data.toString('base64') }
      }
    } catch {
      // The next one, if any.
    }
  }
  return undefined
}
