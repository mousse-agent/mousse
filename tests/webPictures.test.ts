/**
 * The keep of pictures from the web (`WebPictures`), on a real folder with the fetcher scripted. Inputs, one row or
 * case each: a picture asked for twice, twice at once, by two chats; a failed read asked again before and after its
 * wait; a chat dropped with a read under way; more pictures than the limits; a new keep over the same folder (a
 * restart) with a copy and a half-written file in it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebPictures } from '../src/mms/webPictures/WebPictures'
import { WebPictureError } from '../src/mms/net-public/publicImageFetch'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 7)])
const BOT = { kind: 'bot' as const, id: 'bot-1' }
const OTHER = { kind: 'bot' as const, id: 'bot-2' }

let folder: string
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'web-pictures-')) })
afterEach(() => rmSync(folder, { recursive: true, force: true }))

function scripted(answer: (url: string) => Promise<Buffer> | Buffer = () => PNG) {
  const asked: string[] = []
  const fetch = async (url: string) => {
    asked.push(url)
    return { bytes: await answer(url), mimeType: 'image/png' }
  }
  return { asked, fetch }
}

const files = (): string[] => {
  const all: string[] = []
  const walk = (dir: string) => { for (const entry of readdirSync(dir, { withFileTypes: true })) entry.isDirectory() ? walk(join(dir, entry.name)) : all.push(entry.name) }
  if (existsSync(folder)) walk(folder)
  return all
}

describe('WebPictures', () => {
  it('fetches a picture once per chat and serves it in pieces from the copy', async () => {
    const web = scripted()
    const pictures = new WebPictures({ folder, fetch: web.fetch })
    const kept = await pictures.get(BOT, 'https://pics.example/a.png#top')
    await pictures.get(BOT, 'https://pics.example/a.png')
    expect(web.asked).toEqual(['https://pics.example/a.png'])
    const piece = await pictures.readPiece(kept, 4, 10)
    expect(piece).toMatchObject({ size: PNG.length, mimeType: 'image/png' })
    expect(piece.data.equals(PNG.subarray(4, 14))).toBe(true)
    // Another chat never shares the copy.
    await pictures.get(OTHER, 'https://pics.example/a.png')
    expect(web.asked).toHaveLength(2)
  })

  it('joins two asks at once into one fetch', async () => {
    let release!: () => void
    const web = scripted(() => new Promise<Buffer>((done) => { release = () => done(PNG) }))
    const pictures = new WebPictures({ folder, fetch: web.fetch })
    const both = Promise.all([pictures.get(BOT, 'https://pics.example/a.png'), pictures.get(BOT, 'https://pics.example/a.png')])
    await new Promise((done) => setTimeout(done, 10))
    release()
    await both
    expect(web.asked).toHaveLength(1)
  })

  it('remembers a failure for a while, then asks again', async () => {
    let now = 1_000
    let fail = true
    const web = scripted(() => {
      if (fail) throw new WebPictureError('refused', 'no')
      return PNG
    })
    const pictures = new WebPictures({ folder, fetch: web.fetch, failureMs: 60_000, now: () => now })
    await expect(pictures.get(BOT, 'https://pics.example/a.png')).rejects.toMatchObject({ code: 'refused' })
    await expect(pictures.get(BOT, 'https://pics.example/a.png')).rejects.toMatchObject({ code: 'refused' })
    expect(web.asked).toHaveLength(1)
    fail = false
    now += 60_001
    await expect(pictures.get(BOT, 'https://pics.example/a.png')).resolves.toMatchObject({ size: PNG.length })
    expect(web.asked).toHaveLength(2)
  })

  it('refuses an address that is not https without fetching', async () => {
    const web = scripted()
    const pictures = new WebPictures({ folder, fetch: web.fetch })
    await expect(pictures.get(BOT, 'http://pics.example/a.png')).rejects.toMatchObject({ code: 'not_https' })
    expect(web.asked).toHaveLength(0)
  })

  it('drops a chat: its copies go, and a read under way for it keeps nothing', async () => {
    let release!: () => void
    let slow = false
    const web = scripted(() => (slow ? new Promise<Buffer>((done) => { release = () => done(PNG) }) : PNG))
    const pictures = new WebPictures({ folder, fetch: web.fetch })
    await pictures.get(BOT, 'https://pics.example/a.png')
    await pictures.get(OTHER, 'https://pics.example/a.png')
    slow = true
    const late = pictures.get(BOT, 'https://pics.example/b.png')
    await new Promise((done) => setTimeout(done, 10))
    await pictures.drop(BOT)
    release()
    await expect(late).rejects.toBeInstanceOf(WebPictureError)
    // Only the other chat's copy is left.
    expect(files()).toHaveLength(1)
    slow = false
    await pictures.get(BOT, 'https://pics.example/a.png')
    expect(web.asked.filter((url) => url.endsWith('/a.png'))).toHaveLength(3)
  })

  it('keeps within its limits, the least recently shown going first', async () => {
    let now = 0
    const web = scripted()
    const pictures = new WebPictures({ folder, fetch: web.fetch, maxFiles: 2, now: () => (now += 10) })
    await pictures.get(BOT, 'https://pics.example/1.png')
    await pictures.get(BOT, 'https://pics.example/2.png')
    await pictures.get(BOT, 'https://pics.example/1.png')
    await pictures.get(BOT, 'https://pics.example/3.png')
    expect(files()).toHaveLength(2)
    // 2 was shown least recently: it went, and is fetched again; 1 stayed.
    await pictures.get(BOT, 'https://pics.example/1.png')
    await pictures.get(BOT, 'https://pics.example/2.png')
    expect(web.asked).toEqual(['https://pics.example/1.png', 'https://pics.example/2.png', 'https://pics.example/3.png', 'https://pics.example/2.png'])
  })

  it('serves copies an earlier run kept, and removes what it left half written', async () => {
    const first = scripted()
    await new WebPictures({ folder, fetch: first.fetch }).get(BOT, 'https://pics.example/a.png')
    const chat = join(folder, 'bot', readdirSync(join(folder, 'bot'))[0]!)
    writeFileSync(join(chat, '.tmp-deadbeef-left'), 'half')
    mkdirSync(join(folder, 'thread'), { recursive: true })
    const again = scripted()
    const pictures = new WebPictures({ folder, fetch: again.fetch })
    await pictures.get(BOT, 'https://pics.example/a.png')
    expect(again.asked).toHaveLength(0)
    expect(readdirSync(chat).some((name) => name.startsWith('.tmp-'))).toBe(false)
  })

  it('fetches again when a kept copy is no longer a picture', async () => {
    const web = scripted()
    const pictures = new WebPictures({ folder, fetch: web.fetch })
    const kept = await pictures.get(BOT, 'https://pics.example/a.png')
    writeFileSync(kept.path, '<svg/>')
    await pictures.get(BOT, 'https://pics.example/a.png')
    expect(web.asked).toHaveLength(2)
  })
})
