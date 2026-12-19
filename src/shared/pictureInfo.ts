/**
 * What a picture is, read from its first bytes without drawing it: its type, the size it shows at (a JPEG turned by
 * its EXIF orientation counts as turned, as the window draws it), and whether it moves (an animated GIF, PNG or WebP).
 * The computer that has a picture sends this with the message that shows it (`BotChatMessage.pictures`), so a window
 * of another computer gives the picture its place before a byte of it arrives, and the content hash lets that window
 * show its own copy again without asking.
 */

/** A picture as a message describes it: its shown size in pixels, whether it moves, and its content's SHA-256. */
export interface PictureInfo {
  width: number
  height: number
  animated?: true
  /** The SHA-256 of the file's bytes, in hex; absent when the computer has not read the whole file yet. */
  hash?: string
  /** The picture's one colour, `#rrggbb`, painted in its box until it is drawn; absent when not read. */
  color?: string
}

/** What `pictureInfoOfBytes` reads from a file's start. */
export interface PictureHead {
  mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
  width: number
  height: number
  animated?: true
}

/** How much of a file's start is read for its size: a JPEG's size comes after its EXIF, which can hold a thumbnail. */
export const PICTURE_HEAD_BYTES = 256 * 1024
/** The largest side taken as a picture's size; a header that says more is not believed. */
export const PICTURE_MAX_SIDE = 65_535
/** The most pictures one message describes. */
export const MAX_MESSAGE_PICTURES = 32

const HASH = /^[0-9a-f]{64}$/
const COLOUR = /^#[0-9a-f]{6}$/

const side = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= PICTURE_MAX_SIDE

/** A picture's description as another computer sent it, or undefined when it is not one. Extra fields are dropped. */
export function asPictureInfo(value: unknown): PictureInfo | undefined {
  if (!value || typeof value !== 'object') return undefined
  const info = value as Record<string, unknown>
  if (!side(info.width) || !side(info.height)) return undefined
  return {
    width: info.width,
    height: info.height,
    ...(info.animated === true ? { animated: true as const } : {}),
    ...(typeof info.hash === 'string' && HASH.test(info.hash) ? { hash: info.hash } : {}),
    ...(typeof info.color === 'string' && COLOUR.test(info.color) ? { color: info.color } : {})
  }
}

/** A message's pictures as another computer sent them: at most `MAX_MESSAGE_PICTURES`, each checked. */
export function asMessagePictures(value: unknown): Record<string, PictureInfo> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const pictures: Record<string, PictureInfo> = {}
  let count = 0
  for (const [key, entry] of Object.entries(value)) {
    if (count >= MAX_MESSAGE_PICTURES) break
    const info = asPictureInfo(entry)
    if (!info || !key || key.length > 4096) continue
    pictures[key] = info
    count += 1
  }
  return count ? pictures : undefined
}

const u16be = (bytes: Uint8Array, at: number) => (bytes[at]! << 8) | bytes[at + 1]!
const u16le = (bytes: Uint8Array, at: number) => bytes[at]! | (bytes[at + 1]! << 8)
const u24le = (bytes: Uint8Array, at: number) => bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16)
const u32be = (bytes: Uint8Array, at: number) => ((bytes[at]! << 24) >>> 0) + (bytes[at + 1]! << 16) + (bytes[at + 2]! << 8) + bytes[at + 3]!
const ascii = (bytes: Uint8Array, at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length))

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function png(bytes: Uint8Array, displayMetadata: boolean): PictureHead | undefined {
  if (bytes.length < 24 || u32be(bytes, 8) !== 13 || ascii(bytes, 12, 4) !== 'IHDR') return undefined
  const width = u32be(bytes, 16)
  const height = u32be(bytes, 20)
  if (!displayMetadata) return { mimeType: 'image/png', width, height }
  // An animated PNG says so (`acTL`) before its first frame's data.
  for (let at = 33; at + 8 <= bytes.length;) {
    const length = u32be(bytes, at)
    const type = ascii(bytes, at + 4, 4)
    if (type === 'acTL') return { mimeType: 'image/png', width, height, animated: true }
    if (type === 'IDAT' || type === 'IEND') break
    at += 12 + length
  }
  return { mimeType: 'image/png', width, height }
}

/** The EXIF orientation in an APP1 segment's bytes (`Exif\0\0` then TIFF), 1 when none. */
function exifOrientation(bytes: Uint8Array, start: number, end: number): number {
  if (end - start < 14 || ascii(bytes, start, 6) !== 'Exif\0\0') return 1
  const tiff = start + 6
  const little = ascii(bytes, tiff, 2) === 'II'
  if (!little && ascii(bytes, tiff, 2) !== 'MM') return 1
  const u16 = (at: number) => (little ? u16le(bytes, at) : u16be(bytes, at))
  const u32 = (at: number) => (little ? (u16le(bytes, at) + u16le(bytes, at + 2) * 65536) : u32be(bytes, at))
  const ifd = tiff + u32(tiff + 4)
  if (ifd + 2 > end) return 1
  const count = u16(ifd)
  for (let index = 0; index < count; index++) {
    const entry = ifd + 2 + index * 12
    if (entry + 12 > end) return 1
    if (u16(entry) === 0x0112) {
      const value = u16(entry + 8)
      return value >= 1 && value <= 8 ? value : 1
    }
  }
  return 1
}

function jpeg(bytes: Uint8Array, displayMetadata: boolean): PictureHead | undefined {
  let orientation = 1
  let at = 2
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return undefined
    let marker = bytes[at + 1]!
    // Fill bytes before a marker.
    while (marker === 0xff && at + 2 < bytes.length) {
      at += 1
      marker = bytes[at + 1]!
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2
      continue
    }
    if (marker === 0xd9 || marker === 0xda) return undefined
    const length = u16be(bytes, at + 2)
    if (length < 2) return undefined
    const body = at + 4
    if (displayMetadata && marker === 0xe1) orientation = exifOrientation(bytes, body, Math.min(bytes.length, at + 2 + length))
    const frame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (frame) {
      if (body + 5 > bytes.length || length < 7) return undefined
      const height = u16be(bytes, body + 1)
      const width = u16be(bytes, body + 3)
      // Turned a quarter (orientations 5 to 8): the window draws it the other way round.
      const turned = orientation >= 5
      return { mimeType: 'image/jpeg', width: turned ? height : width, height: turned ? width : height }
    }
    at += 2 + length
  }
  return undefined
}

function gif(bytes: Uint8Array, displayMetadata: boolean): PictureHead | undefined {
  if (bytes.length < 13) return undefined
  const width = u16le(bytes, 6)
  const height = u16le(bytes, 8)
  if (!displayMetadata) return { mimeType: 'image/gif', width, height }
  // It moves when it loops (the NETSCAPE2.0 extension) or a second frame is in what was read.
  let frames = 0
  let animated = false
  let at = 13 + (bytes[10]! & 0x80 ? 3 * (2 << (bytes[10]! & 0x07)) : 0)
  const skipBlocks = (from: number): number => {
    let next = from
    while (next < bytes.length && bytes[next] !== 0) next += bytes[next]! + 1
    return next + 1
  }
  while (at < bytes.length && !animated) {
    const block = bytes[at]
    if (block === 0x21) {
      if (bytes[at + 1] === 0xff && ascii(bytes, at + 3, 11) === 'NETSCAPE2.0') animated = true
      at = skipBlocks(at + 2)
    } else if (block === 0x2c) {
      frames += 1
      if (frames > 1) animated = true
      const flags = bytes[at + 9] ?? 0
      at += 10 + (flags & 0x80 ? 3 * (2 << (flags & 0x07)) : 0)
      at = skipBlocks(at + 1)
    } else break
  }
  return { mimeType: 'image/gif', width, height, ...(animated ? { animated: true as const } : {}) }
}

function webp(bytes: Uint8Array): PictureHead | undefined {
  if (bytes.length < 30) return undefined
  const chunk = ascii(bytes, 12, 4)
  if (chunk === 'VP8 ') {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return undefined
    return { mimeType: 'image/webp', width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff }
  }
  if (chunk === 'VP8L') {
    if (bytes[20] !== 0x2f) return undefined
    const bits = bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24)
    return { mimeType: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X') {
    const animated = (bytes[20]! & 0x02) !== 0
    return { mimeType: 'image/webp', width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1, ...(animated ? { animated: true as const } : {}) }
  }
  return undefined
}

/** Read the header dimensions. Chat previews also read orientation and animation metadata. */
export function readPictureHeader(bytes: Uint8Array, displayMetadata = false): PictureHead | undefined {
  if (bytes.length >= 8 && PNG.every((value, index) => bytes[index] === value)) return png(bytes, displayMetadata)
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return jpeg(bytes, displayMetadata)
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(ascii(bytes, 0, 6))) return gif(bytes, displayMetadata)
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return webp(bytes)
  return undefined
}

/** A PNG, JPEG, GIF or WebP's type, displayed size and motion, with a limit on the size it can claim. */
export function pictureInfoOfBytes(bytes: Uint8Array): PictureHead | undefined {
  const head = readPictureHeader(bytes, true)
  return head && side(head.width) && side(head.height) ? head : undefined
}

/**
 * The widths a picture is drawn at for another computer's window (`bots.chat.file`'s `width`): the one at or above the
 * box it is shown in, in device pixels, so windows share each drawing.
 */
export const THUMBNAIL_WIDTHS = [320, 480, 640, 960, 1280, 1600] as const

/** The width a picture shown `width` device pixels wide is drawn at: the next of `THUMBNAIL_WIDTHS`, or the largest. */
export function thumbnailWidth(width: number): number {
  return THUMBNAIL_WIDTHS.find((step) => step >= width) ?? THUMBNAIL_WIDTHS.at(-1)!
}

/** The most a picture in a chat takes, and the least either side gets (a thin strip stays visible). */
export interface PictureBounds {
  maxWidth: number
  maxHeight: number
  minSide?: number
}

/**
 * The box a picture takes in a chat: its own shape, no larger than it is nor than `bounds`, and no side under
 * `minSide` (the picture is then fitted inside, never stretched). The same for a picture still loading as once drawn.
 */
export function pictureBox(info: Pick<PictureInfo, 'width' | 'height'>, bounds: PictureBounds): { width: number; height: number } {
  const scale = Math.min(1, bounds.maxWidth / info.width, bounds.maxHeight / info.height)
  const min = bounds.minSide ?? 32
  return {
    width: Math.max(min, Math.min(bounds.maxWidth, Math.round(info.width * scale))),
    height: Math.max(min, Math.min(bounds.maxHeight, Math.round(info.height * scale)))
  }
}
