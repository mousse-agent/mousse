/**
 * Pictures drawn as wide as a chat's box on the computer that has them, with real Sharp: a phone photo turned by its
 * EXIF comes out upright and of the shape its description gives, much smaller than the file; a picture that moves, or
 * is small already, is not drawn again (the file itself is read); and each picture's one colour is read for its box.
 */
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PictureInfos } from '../src/mms/pictures/PictureInfos'
import { PictureThumbs } from '../src/mms/pictures/PictureThumbs'
import { pictureInfoOfBytes } from '../src/shared/pictureInfo'
import { readBotFilePage } from '../src/mms/bridge/remote/botFiles'
import { imagePart } from '../src/mms/bridge/remote/RemoteBots'
import { realpathSync } from 'node:fs'

/** A noisy photo, so it does not compress to nothing: `width` by `height`, saved with an EXIF orientation. */
async function photo(width: number, height: number, orientation?: number): Promise<Buffer> {
  const pixels = Buffer.alloc(width * height * 3)
  for (let at = 0; at < pixels.length; at++) pixels[at] = (at * 2654435761) >>> 24
  const image = sharp(pixels, { raw: { width, height, channels: 3 } }).jpeg({ quality: 92 })
  return (orientation ? image.withMetadata({ orientation }) : image).toBuffer()
}

describe('a picture drawn as wide as its box', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'picture-thumbs-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('comes out upright, the shape its description gives, as a WebP a fraction of the file', async () => {
    const path = join(dir, 'phone.jpg')
    writeFileSync(path, await photo(2000, 1500, 6))
    const infos = new PictureInfos()
    const info = (await infos.of(path))!
    // Turned a quarter by its EXIF: drawn tall.
    expect(info).toMatchObject({ width: 1500, height: 2000 })
    const thumb = (await new PictureThumbs(infos).of(path, 600, statSync(path).size))!
    expect(pictureInfoOfBytes(thumb.data)).toMatchObject({ mimeType: 'image/webp', width: 640, height: 853 })
    expect([thumb.width, thumb.height, thumb.of]).toEqual([640, 853, info.hash])
    expect(thumb.data.length).toBeLessThan(statSync(path).size / 4)
  })

  it('is not drawn for a picture that moves, or one not wider than its box', async () => {
    const infos = new PictureInfos()
    const thumbs = new PictureThumbs(infos)
    const moving = join(dir, 'moving.gif')
    // Two frames, 800 by 600.
    const le16 = (value: number) => Buffer.from([value & 255, value >>> 8])
    const frame = Buffer.concat([Buffer.from([0x2c]), le16(0), le16(0), le16(800), le16(600), Buffer.from([0, 2, 2, 0x4c, 0x01, 0])])
    writeFileSync(moving, Buffer.concat([Buffer.from('GIF89a'), le16(800), le16(600), Buffer.from([0, 0, 0]), frame, frame, Buffer.from([0x3b])]))
    expect(await infos.of(moving)).toMatchObject({ width: 800, height: 600, animated: true })
    expect(await thumbs.of(moving, 320, statSync(moving).size)).toBeUndefined()
    const narrow = join(dir, 'narrow.jpg')
    writeFileSync(narrow, await photo(300, 200))
    expect(await thumbs.of(narrow, 320, statSync(narrow).size)).toBeUndefined()
  })

  it('reads each picture’s one colour for its box', async () => {
    const path = join(dir, 'red.png')
    writeFileSync(path, await sharp({ create: { width: 400, height: 300, channels: 3, background: '#d02010' } }).png().toBuffer())
    expect((await new PictureInfos().of(path))?.color).toBe('#d02010')
  })

  it('goes to another device in pages of the drawing only when it asks for one, and says what the picture is', async () => {
    const folder = join(dir, 'files')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(folder)
    const bytes = await photo(3000, 2000)
    writeFileSync(join(folder, 'big.jpg'), bytes)
    const infos = new PictureInfos()
    const thumbs = new PictureThumbs(infos)
    // An older device asks as before: the file itself, its first page as it always was.
    const plain = await readBotFilePage(folder, 'big.jpg', 0, { infos, thumbs })
    expect(plain).toMatchObject({ mime: 'image/jpeg', size: bytes.length, image: true })
    expect(plain.info).toBeUndefined()
    expect(plain.thumb).toBeUndefined()
    // A newer one: the picture drawn 960 wide for a 900-pixel box, in a few pages.
    const first = await readBotFilePage(folder, 'big.jpg', 0, { infos, thumbs, width: 900, describe: true })
    expect(first).toMatchObject({ mime: 'image/webp', image: true, info: { width: 3000, height: 2000 }, thumb: { width: 960, height: 640 } })
    expect(first.size).toBeLessThan(bytes.length / 4)
    const pages = [Buffer.from(first.dataB64, 'base64')]
    for (let offset = pages[0]!.length; offset < first.size; offset += pages.at(-1)!.length) {
      const page = await readBotFilePage(folder, 'big.jpg', offset, { infos, thumbs, width: 900 })
      expect(page.thumb).toEqual(first.thumb)
      pages.push(Buffer.from(page.dataB64, 'base64'))
    }
    expect(pictureInfoOfBytes(Buffer.concat(pages))).toMatchObject({ mimeType: 'image/webp', width: 960, height: 640 })
  })

  it('goes to another device as a bot chat attachment drawn small when it asks with a width, and whole otherwise', async () => {
    const folder = realpathSync(dir)
    const path = join(folder, 'photo.png')
    writeFileSync(path, await sharp(await photo(1200, 800)).png().toBuffer())
    const file = { name: 'photo.png', path, folder }
    const thumbs = new PictureThumbs(new PictureInfos())
    // Over the 1.5 MiB the file itself may be: without a width it is refused, as before.
    expect(statSync(path).size).toBeGreaterThan(1536 * 1024)
    await expect(imagePart(file, 0)).rejects.toMatchObject({ code: 'too_large' })
    // With one: the parts are of a WebP drawn that wide, a fraction of the file.
    const first = await imagePart(file, 0, { width: 300, thumbs })
    expect(first).toMatchObject({ mime: 'image/webp', thumb: { width: 320, height: 213 } })
    expect(first.size).toBeLessThan(statSync(path).size / 4)
    const parts: Buffer[] = []
    for (let offset = 0; offset < first.size; ) {
      const part = await imagePart(file, offset, { width: 300, thumbs })
      parts.push(Buffer.from(part.dataB64, 'base64'))
      offset += parts.at(-1)!.length
    }
    expect(pictureInfoOfBytes(Buffer.concat(parts))).toMatchObject({ mimeType: 'image/webp', width: 320, height: 213 })
    // Asked wider than the picture, it is not drawn, and the file itself is still too large.
    await expect(imagePart(file, 0, { width: 2000, thumbs })).rejects.toMatchObject({ code: 'too_large' })
    // A small picture asked with a width no smaller than it is the file itself.
    const small = join(folder, 'small.jpg')
    writeFileSync(small, await photo(200, 100))
    const whole = await imagePart({ name: 'small.jpg', path: small, folder }, 0, { width: 300, thumbs })
    expect(whole).toMatchObject({ mime: 'image/jpeg', size: statSync(small).size })
    expect(whole.thumb).toBeUndefined()
  })
})
