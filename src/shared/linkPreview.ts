/**
 * Links whose message shows a preview: a video, reel or post on YouTube, Instagram or Facebook. This file decides which
 * addresses count and what is ever asked for; the phone app has the same file, held to the same table
 * (`test-vectors/link-previews.json`).
 *
 * A link that counts is rebuilt from its parts (`address`): the site, what it is and its id, never the rest of what was
 * typed. So nothing else of a message, no tracking tag and no address of any other site reaches the network.
 */

export type LinkPreviewSite = 'youtube' | 'instagram' | 'facebook'

export interface PreviewLink {
  site: LinkPreviewSite
  /** The address asked about: rebuilt, `https:`, without tracking or anything else typed. */
  address: string
  /** The link as typed, which a tap opens. */
  url: string
  /** Its place in the text. */
  start: number
  end: number
  /** A reel or a Short: its box is upright before its picture is known. */
  tall: boolean
}

/** What a preview shows. Text is plain, already cut to size. */
export interface LinkPreview {
  site: LinkPreviewSite
  title: string
  author?: string
  /** A video's length in seconds, when the site says it. */
  seconds?: number
  video: boolean
  /** The thumbnail, drawn small: its type, size in pixels and bytes in base64. */
  image?: { mime: string; width: number; height: number; data: string }
}

export const LINK_PREVIEW_METHOD = 'links.preview'
export const LINK_PREVIEW_TITLE_MAX = 200
export const LINK_PREVIEW_AUTHOR_MAX = 80
/** The most bytes of a thumbnail: with its text, a preview fits one reply to a phone. */
export const LINK_PREVIEW_IMAGE_MAX_BYTES = 40 * 1024
/** The longest link read. */
const MAX_LINK = 2048

export const LINK_PREVIEW_DOMAINS: Readonly<Record<LinkPreviewSite, string>> = { youtube: 'youtube.com', instagram: 'instagram.com', facebook: 'facebook.com' }

type Found = Pick<PreviewLink, 'site' | 'address' | 'tall'>

const YOUTUBE_ID = /^[\w-]{11}$/
const CODE = /^[\w-]{5,64}$/
const NUMBER = /^\d{5,25}$/
const POST = /^(?:\d{5,25}|pfbid\w{10,120})$/
const PAGE = /^[\w.-]{1,100}$/

function youtube(host: string, path: string[], query: URLSearchParams): Found | null {
  const short = path[0] === 'shorts'
  const id = host === 'youtu.be' ? path[0] : path[0] === 'watch' ? query.get('v') : short || path[0] === 'live' || path[0] === 'embed' ? path[1] : null
  if (!id || !YOUTUBE_ID.test(id)) return null
  return { site: 'youtube', address: short ? `https://www.youtube.com/shorts/${id}` : `https://www.youtube.com/watch?v=${id}`, tall: short }
}

const INSTAGRAM_KINDS: Readonly<Record<string, string>> = { p: 'p', reel: 'reel', reels: 'reel', tv: 'tv' }

function instagram(path: string[]): Found | null {
  const found = (address: string, tall: boolean): Found => ({ site: 'instagram', address: `https://www.instagram.com/${address}/`, tall })
  if (path[0] === 'share') {
    const kind = path.length > 2 ? INSTAGRAM_KINDS[path[1]!] : undefined
    const token = path.length > 2 ? path[2]! : path[1]
    if (!token || !CODE.test(token) || (path.length > 2 && !kind)) return null
    return found(kind ? `share/${kind}/${token}` : `share/${token}`, kind === 'reel')
  }
  // `/reel/<code>`, or under the account's name: `/<name>/reel/<code>`.
  const at = INSTAGRAM_KINDS[path[0]!] ? 0 : 1
  const kind = INSTAGRAM_KINDS[path[at]!]
  const code = path[at + 1]
  if (!kind || !code || code === 'audio' || !CODE.test(code)) return null
  return found(`${kind}/${code}`, kind === 'reel')
}

function facebook(host: string, path: string[], query: URLSearchParams): Found | null {
  const found = (address: string, tall = false): Found => ({ site: 'facebook', address, tall })
  const [first, second, third] = path
  if (host === 'fb.watch') return first && CODE.test(first) ? found(`https://fb.watch/${first}/`) : null
  if (first === 'share') {
    const kind = third && /^[rvp]$/.test(second!) ? second : undefined
    const token = third ?? second
    if (!token || !CODE.test(token) || (third && !kind)) return null
    return found(`https://www.facebook.com/share/${kind ? `${kind}/` : ''}${token}/`, kind === 'r')
  }
  if (first === 'reel' || first === 'reels') return second && NUMBER.test(second) ? found(`https://www.facebook.com/reel/${second}/`, true) : null
  if (first === 'watch' || first === 'video.php') {
    const id = query.get('v')
    return id && NUMBER.test(id) ? found(`https://www.facebook.com/watch/?v=${id}`) : null
  }
  const last = path.at(-1)!
  if (path.length < 3 || path.length > 4 || !PAGE.test(first!)) return null
  if (second === 'videos' && NUMBER.test(last)) return found(`https://www.facebook.com/watch/?v=${last}`)
  if (second === 'posts' && POST.test(last)) return found(`https://www.facebook.com/${first}/posts/${last}`)
  return null
}

/** What `value` links to when it is one of the links that show a preview; null for every other address. */
export function previewLinkOf(value: string): Found | null {
  if (value.length > MAX_LINK) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port) return null
  const host = url.hostname.replace(/^(?:www|m|web|music)\./, '')
  const path = url.pathname.split('/').filter(Boolean)
  if (!path.length) return null
  if (host === 'youtube.com' || host === 'youtu.be' || host === 'youtube-nocookie.com') return youtube(host, path, url.searchParams)
  if (host === 'instagram.com' || host === 'instagr.am') return instagram(path)
  if (host === 'facebook.com' || host === 'fb.com' || host === 'fb.watch') return facebook(host, path, url.searchParams)
  return null
}

const spaces = (value: string): string => ' '.repeat(value.length)
/** What no preview is looked for in, blanked in place: code, a quoted line, and a link already written as Markdown (`<…>`, `[…](…)`). `(?![\s\S])` is the end of the text: under `m`, `$` ends a line. */
const QUIET = /```[\s\S]*?(?:```|(?![\s\S]))|~~~[\s\S]*?(?:~~~|(?![\s\S]))|`[^`\n]+`|^[ \t]*>.*$|<https?:\/\/[^\s<>]*>|\[[^\]\n]*\]\([^)\n]*\)/gim
const LINK = /https?:\/\/[^\s<>"'`]+/gi
const TAIL = /[.,;:!?)\]}*_~]+$/

/** Every link of `text` that would show a preview, in order. */
export function previewLinks(text: string): PreviewLink[] {
  if (!/https?:\/\//i.test(text)) return []
  const links: PreviewLink[] = []
  for (const match of text.replace(QUIET, spaces).matchAll(LINK)) {
    // Glued to a word (`xhttps://…`), it is no link in the drawn message either.
    if (match.index > 0 && /[\w/]/.test(text[match.index - 1]!)) continue
    const url = match[0].replace(TAIL, '')
    const found = previewLinkOf(url)
    if (found) links.push({ ...found, url, start: match.index, end: match.index + url.length })
  }
  return links
}

/** The link whose preview a message shows: its first, as in other messaging apps. */
export function previewLinkIn(text: string): PreviewLink | null {
  return previewLinks(text)[0] ?? null
}

/**
 * The message whose preview was dismissed before sending, as it is sent: each link in Markdown's own `<…>`, which every
 * app draws as the same link and which shows no preview (`QUIET`). So the choice goes wherever the message goes.
 */
export function withoutLinkPreviews(text: string): string {
  return previewLinks(text).reduceRight((out, { start, end, url }) => `${out.slice(0, start)}<${url}>${out.slice(end)}`, text)
}

/** `text` as its author typed it, for Copy: the `<…>` a dismissed preview left around a link is gone. */
export function copiedLinkText(text: string): string {
  return text.replace(/<(https?:\/\/[^\s<>]+)>/gi, (whole, url: string) => (previewLinkOf(url) ? url : whole))
}

/**
 * The words shown beside a preview that is there: without its link where the link stands apart from them (alone, at the
 * start or end, or on a line of its own), whole where it is part of a sentence. The message itself never changes.
 */
export function textBesidePreview(text: string, { start, end }: PreviewLink): string {
  const before = text.slice(0, start)
  const after = text.slice(end)
  if (!after.trim()) return before.trimEnd()
  if (!before.trim()) return after.trimStart()
  if (!/\n[ \t]*$/.test(before) || !/^[ \t]*\n/.test(after)) return text
  // An empty line on either side stays: without it, the words after a quote would join the quote.
  const gap = /\n[ \t]*\n[ \t]*$/.test(before) || /^[ \t]*\n[ \t]*\n/.test(after) ? '\n\n' : '\n'
  return before.trimEnd() + gap + after.replace(/^\s*\n/, '')
}

/** A video's length as people write it: 0:09, 3:33, 1:02:03. */
export function previewLength(seconds: number): string {
  const two = (value: number) => String(value).padStart(2, '0')
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  return hours ? `${hours}:${two(minutes)}:${two(seconds % 60)}` : `${minutes}:${two(seconds % 60)}`
}

/**
 * The shape of a thumbnail's box, width over height: the picture's own, kept between a little upright and wide so no
 * picture takes the whole chat; before the picture is known, what its link says.
 */
export function previewShape(link: Pick<PreviewLink, 'tall'>, image?: { width: number; height: number }): number {
  // YouTube's still of a Short can come wide, with bars at its sides: the box stays upright and crops them.
  if (link.tall) return Math.min(0.8, Math.max(0.7, image ? image.width / image.height : 0.8))
  return image ? Math.min(1.91, Math.max(0.8, image.width / image.height)) : 16 / 9
}

const plain = (value: unknown, max: number): string | undefined => {
  if (typeof value !== 'string') return undefined
  // Control and direction marks could redraw the line around them.
  const line = value.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim()
  const letters = [...line]
  return line ? (letters.length > max ? `${letters.slice(0, max - 1).join('').trimEnd()}…` : line) : undefined
}

/** A preview as the app shows it, each field checked and cut; null when it is none. Used on what a site or a computer sent. */
export function asLinkPreview(value: unknown): LinkPreview | null {
  if (!value || typeof value !== 'object') return null
  const { site, title, author, seconds, video, image } = value as Record<string, unknown>
  const words = plain(title, LINK_PREVIEW_TITLE_MAX)
  if (typeof site !== 'string' || !Object.hasOwn(LINK_PREVIEW_DOMAINS, site) || !words) return null
  const by = plain(author, LINK_PREVIEW_AUTHOR_MAX)
  const picture = image && typeof image === 'object' ? (image as Record<string, unknown>) : undefined
  const side = (size: unknown): size is number => Number.isInteger(size) && (size as number) > 0 && (size as number) <= 10_000
  const shown = picture && /^image\/(?:png|jpeg|webp)$/.test(String(picture.mime)) && side(picture.width) && side(picture.height) &&
    typeof picture.data === 'string' && picture.data.length <= Math.ceil(LINK_PREVIEW_IMAGE_MAX_BYTES / 3) * 4 && /^[A-Za-z0-9+/]+={0,2}$/.test(picture.data)
  return {
    site: site as LinkPreviewSite, title: words, ...(by ? { author: by } : {}),
    ...(Number.isInteger(seconds) && (seconds as number) > 0 && (seconds as number) < 360_000 ? { seconds: seconds as number } : {}),
    video: video === true,
    ...(shown ? { image: { mime: picture.mime as string, width: picture.width as number, height: picture.height as number, data: picture.data as string } } : {})
  }
}
