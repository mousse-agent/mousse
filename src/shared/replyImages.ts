/**
 * Pictures a reply shows by a file's path (`![alt](C:\shots\page.png)`, `![alt](file:///home/me/page.png)`). One rule
 * for the window that draws them and for the computer that runs the thread, which hands another computer a picture
 * only when the reply it names shows that exact source (`thread.replyImage`).
 */

/** The file types a reply's picture may have, by name. */
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp'])
/** The types a picture must turn out to be once read: never SVG, which can carry scripts. */
export const SHOWN_IMAGE_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
/** The largest picture file another computer hands over for a reply. */
export const REPLY_IMAGE_MAX_BYTES = 25 * 1024 * 1024

const CODE = /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|`[^`\n]*`/g
/** A Markdown image; its address may hold balanced parentheses, as CommonMark allows (`…/Tower_(1889).jpg`). */
const IMAGE = /!\[([^\]\n]*)\]\(\s*(?:<([^>\n]*)>|((?:[^\s()]|\([^\s()]*\))+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g

/** The images a Markdown text shows (`![alt](src)`), in order, leaving out examples in code. */
export function markdownImages(text: string): Array<{ src: string; alt?: string }> {
  if (!text.includes('![')) return []
  const images: Array<{ src: string; alt?: string }> = []
  for (const match of text.replace(CODE, '').matchAll(IMAGE)) {
    const src = (match[2] ?? match[3] ?? '').trim()
    if (src) images.push({ src, alt: match[1]?.trim() || undefined })
  }
  return images
}

/** True when a file name or path ends in a type a chat shows as a picture. */
export function isImageFile(name: string): boolean {
  const extension = /\.([a-z0-9]+)$/i.exec(name.trim())?.[1]?.toLowerCase()
  return extension !== undefined && IMAGE_EXTENSIONS.has(extension)
}

const DRIVE = /^[A-Za-z]:[\\/]/

const decoded = (value: string): string | null => {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

/**
 * The picture file an image's `src` names: a full local path or a `file:` URL of one, ending in a picture type. Null
 * for anything else: relative paths, network shares, other schemes and other file types.
 */
export function localImagePath(src: string): string | null {
  const value = src.trim()
  let path: string | null = value
  if (/^file:/i.test(value)) {
    let url: URL
    try {
      url = new URL(value)
    } catch {
      return null
    }
    if (url.host && url.host !== 'localhost') return null
    path = decoded(url.pathname)
    // file:///C:/photo.png names C:/photo.png.
    if (path && /^\/[a-zA-Z]:[\\/]/.test(path)) path = path.slice(1)
  } else {
    // Markdown escapes a path's spaces and other characters (%20).
    path = decoded(value)
  }
  if (!path || path.includes('\0') || /^[\\/]{2}/.test(path)) return null
  if (!DRIVE.test(path) && !path.startsWith('/')) return null
  return isImageFile(path) ? path : null
}

/**
 * The picture file `src` names when a reply's text shows that file as an image, outside code; null otherwise. `src`
 * may be spelled as the text writes it or as a Markdown renderer hands it on (`C:%5Cshots%5Cpage.png`): both name the
 * same file once decoded.
 */
export function replyImagePath(text: string, src: string): string | null {
  const path = localImagePath(src)
  if (!path) return null
  return markdownImages(text).some((image) => localImagePath(image.src) === path) ? path : null
}

/** The web address an image's `src` names: `https:` only, as one spelling (`URL.href`, without its `#` part); else null. */
export function webImageAddress(src: string): string | null {
  const value = src.trim()
  if (!/^https:\/\//i.test(value)) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password) return null
    url.hash = ''
    return url.href
  } catch {
    return null
  }
}

/**
 * The web address `src` names when a reply's text shows that address as an image, outside code; null otherwise. The
 * only way a service agrees to fetch a picture from the web: a window, or another computer, can ask for what a reply
 * shows, never for an address of its own choosing.
 */
export function replyWebImage(text: string, src: string): string | null {
  const address = webImageAddress(src)
  if (!address) return null
  const shown = [...markdownImages(text).map((image) => image.src), ...htmlImages(text)]
  return shown.some((image) => webImageAddress(image) === address) ? address : null
}

const HTML_IMAGE = /<img\b[^>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
/** The addresses of the HTML pictures (`<img src="…">`) a text shows, outside code: a chat draws those too. */
function htmlImages(text: string): string[] {
  if (!/<img/i.test(text)) return []
  return [...text.replace(CODE, '').matchAll(HTML_IMAGE)].map((match) => (match[1] ?? match[2] ?? '').replace(/&amp;/g, '&').trim()).filter(Boolean)
}

/** The picture type the first bytes of a file say it is, or undefined when they are no picture a chat shows. */
export function imageTypeOfBytes(bytes: Uint8Array): string | undefined {
  const at = (index: number, ...values: number[]) => values.every((value, offset) => bytes[index + offset] === value)
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png'
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (at(0, 0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif'
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp'
  return undefined
}
