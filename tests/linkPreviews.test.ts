/**
 * Reading a link's preview (`readLinkPreview`, `LinkPreviews`): each site's answers as recorded from it on 2026-12-30,
 * cut to the parts read, with made-up posts. The network is `node:https` replaced, below the real fetcher, so every
 * host asked and every refusal is the real one.
 */
import { EventEmitter } from 'node:events'
import * as dns from 'node:dns/promises'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import * as https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { BRIDGE_REMOTE_METHODS, validateRemoteParams } from '../src/mms/bridge/remote'
import { LINK_PREVIEW_NONE_MS, LinkPreviews } from '../src/mms/linkPreviews/LinkPreviews'
import { readLinkPreview } from '../src/mms/linkPreviews/readLinkPreview'
import type { LinkPreview } from '../src/shared/linkPreview'

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }))
vi.mock('node:https', () => ({ request: vi.fn() }))

type Answer = { status?: number; location?: string; body?: Buffer | string }
let asked: string[] = []
let sent: Array<Record<string, string>> = []
function web(answers: Record<string, Answer>, names: Record<string, string> = {}) {
  asked = []
  sent = []
  vi.mocked(dns.lookup).mockImplementation((async (host: string) => [{ address: names[host] ?? '93.184.216.34', family: 4 }]) as never)
  vi.mocked(https.request).mockImplementation(((options: any, callback: any) => {
    const req = new EventEmitter() as any
    req.destroy = () => undefined
    req.end = () => {
      const url = `${options.hostname}${options.path}`
      asked.push(url)
      sent.push(options.headers)
      const answer = answers[url] ?? { status: 404 }
      const res = new EventEmitter() as any
      res.statusCode = answer.status ?? (answer.location ? 302 : 200)
      res.headers = answer.location ? { location: answer.location } : {}
      res.destroy = () => res.emit('aborted')
      callback(res)
      const body = Buffer.from(answer.body ?? '')
      for (let at = 0; at < body.length; at += 1000) res.emit('data', body.subarray(at, at + 1000))
      res.emit('end')
    }
    return req
  }) as never)
}
const read = (address: string) => readLinkPreview(address, new AbortController().signal)
const tags = (values: Record<string, string>) => `<html><head>${Object.entries(values).map(([name, value]) => `<meta property="og:${name}" content="${value}" />`).join('\n')}</head><body>${'x'.repeat(5000)}`
const oembed = (path: string, address: string) => `${path}${encodeURIComponent(address)}`

let wide: Buffer, upright: Buffer, avif: Buffer
beforeAll(async () => {
  const picture = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: '#3a6' } })
  ;[wide, upright, avif] = await Promise.all([picture(1280, 720).jpeg().toBuffer(), picture(1080, 1920).jpeg().toBuffer(), picture(960, 540).avif({ effort: 0 }).toBuffer()])
})
beforeEach(() => vi.clearAllMocks())

describe('readLinkPreview', () => {
  const watch = 'https://www.youtube.com/watch?v=AbCdEfGhI_1'
  const youtube = { [oembed('www.youtube.com/oembed?format=json&url=', watch)]: { body: JSON.stringify({ title: 'A garden in ten minutes', author_name: 'Green Hands', html: '<iframe>' }) } }

  it('reads a YouTube video: title, channel, length and thumbnail, telling the site only the video', async () => {
    web({ ...youtube, 'www.youtube.com/watch?v=AbCdEfGhI_1': { body: `<head></head>${' '.repeat(9000)}<meta itemprop="duration" content="PT1H2M3S">` }, 'i.ytimg.com/vi/AbCdEfGhI_1/hq720.jpg': { body: wide } })
    const preview = await read(watch)
    expect(preview).toMatchObject({ site: 'youtube', title: 'A garden in ten minutes', author: 'Green Hands', seconds: 3723, video: true, image: { mime: 'image/webp', width: 640, height: 360 } })
    for (const headers of sent) expect(Object.keys(headers).sort()).toEqual(['accept', 'host', 'user-agent'])
  })

  it('shows a Short upright, and without its length or picture when the site gives neither', async () => {
    const short = 'https://www.youtube.com/shorts/AbCdEfGhI_1'
    const said = { [oembed('www.youtube.com/oembed?format=json&url=', short)]: { body: JSON.stringify({ title: 'Tiny', author_name: 'Green Hands' }) } }
    web({ ...said, 'i.ytimg.com/vi/AbCdEfGhI_1/oar2.jpg': { body: upright } })
    expect((await read(short))!.image).toMatchObject({ width: 640, height: 1138 })
    web(said)
    expect(await read(short)).toEqual({ site: 'youtube', title: 'Tiny', author: 'Green Hands', video: true })
  })

  it('reads an Instagram reel, through a share link too', async () => {
    const reel = 'https://www.instagram.com/reel/Code_12-ab/'
    const said = { [oembed('www.instagram.com/api/v1/oembed/?url=', reel)]: { body: JSON.stringify({ title: 'Rain on the roof', author_name: 'monsoon.diary', thumbnail_url: 'https://instagram.fmaa3-3.fna.fbcdn.net/v/a.jpg?oh=1' }) }, 'instagram.fmaa3-3.fna.fbcdn.net/v/a.jpg?oh=1': { body: upright } }
    web(said)
    const direct = await read(reel)
    expect(direct).toMatchObject({ site: 'instagram', title: 'Rain on the roof', author: 'monsoon.diary', video: true, image: { width: 640 } })
    web({ ...said, 'www.instagram.com/share/reel/Tok_en123/': { location: 'https://www.instagram.com/reel/Code_12-ab/?igsh=x' }, 'www.instagram.com/reel/Code_12-ab/?igsh=x': { body: tags({}) } })
    expect(await read('https://www.instagram.com/share/reel/Tok_en123/')).toEqual(direct)
  })

  it('reads an Instagram post from its page when the short answer is refused', async () => {
    web({ 'www.instagram.com/p/Code_12-ab/': { body: tags({ title: 'Monsoon Diary on Instagram: &quot;Rain &#x26; tea&quot;', image: 'https://scontent.cdninstagram.com/v/p.jpg?a=1&amp;b=2', type: 'article' }) }, 'scontent.cdninstagram.com/v/p.jpg?a=1&b=2': { body: wide } })
    expect(await read('https://www.instagram.com/p/Code_12-ab/')).toMatchObject({ title: 'Rain & tea', author: 'Monsoon Diary', video: false, image: { width: 640 } })
  })

  it('reads a Facebook reel from its page, whose picture is AVIF, without the counts in its title', async () => {
    web({ 'www.facebook.com/reel/1234567890123/': { body: tags({ title: '1.6M views &#xb7; 32K reactions | We are going | The Page', description: 'We are going', image: 'https://scontent.fmaa3-2.fna.fbcdn.net/v/x.avif', type: 'video.other' }) }, 'scontent.fmaa3-2.fna.fbcdn.net/v/x.avif': { body: avif } })
    expect(await read('https://www.facebook.com/reel/1234567890123/')).toMatchObject({ site: 'facebook', title: 'We are going', author: 'The Page', video: true, image: { mime: 'image/webp', width: 640, height: 360 } })
  })

  it('leaves the counts out of a title in any language', async () => {
    web({ 'www.facebook.com/reel/1234567890123/': { body: tags({ title: '10L பார்வைகள் · 18K உணர்ச்சிகள் | We are going | The Page', url: 'https://www.facebook.com/reel/1234567890123/' }) } })
    expect(await read('https://www.facebook.com/reel/1234567890123/')).toMatchObject({ title: 'We are going', author: 'The Page' })
  })

  it.each([
    ['a post that is gone', { 'www.facebook.com/reel/1234567890123/': { status: 404 } }],
    ['a page that asks to log in', { 'www.facebook.com/reel/1234567890123/': { body: tags({ title: 'Log into Facebook' }) } }],
    ['a video that is gone, whose page is the site’s own', { 'www.facebook.com/reel/1234567890123/': { body: tags({ title: 'Discover popular videos | Facebook', description: 'Video is the place to enjoy videos', type: 'article', url: 'https://www.facebook.com/watch/' }) } }],
    ['a page that only names the site', { 'www.facebook.com/reel/1234567890123/': { body: tags({ title: 'Facebook' }) } }]
  ])('shows no preview for %s', async (_label, answers) => {
    web(answers as Record<string, Answer>)
    expect(await read('https://www.facebook.com/reel/1234567890123/').catch(() => null)).toBeNull()
  })

  it.each([
    ['another site', 'https://evil.example/x'], ['an open redirect of another name', 'https://www.facebook.com.evil.example/x'],
    ['this computer', 'https://127.0.0.1/x'], ['plain http', 'http://www.facebook.com/x']
  ])('never follows a page to %s', async (_label, location) => {
    web({ 'www.facebook.com/share/r/1AbCdEfGh2/': { location } })
    await expect(read('https://www.facebook.com/share/r/1AbCdEfGh2/')).rejects.toThrow()
    expect(asked).toEqual(['www.facebook.com/share/r/1AbCdEfGh2/'])
  })

  it('asks nothing when the site’s own name points into this network', async () => {
    web({}, { 'www.facebook.com': '192.168.1.10' })
    await expect(read('https://www.facebook.com/reel/1234567890123/')).rejects.toThrow()
    expect(asked).toEqual([])
  })

  it.each(['https://tracker.example/p.jpg', 'https://10.0.0.5/p.jpg', 'http://scontent.fbcdn.net/p.jpg', 'https://fbcdn.net.evil.example/p.jpg', 'https://notfbcdn.net/p.jpg'])('shows the words alone when a page names the picture %s', async (image) => {
    web({ 'www.facebook.com/reel/1234567890123/': { body: tags({ title: 'We are going | The Page', image }) } })
    expect(await read('https://www.facebook.com/reel/1234567890123/')).toEqual({ site: 'facebook', title: 'We are going', author: 'The Page', video: true })
    expect(asked).toEqual(['www.facebook.com/reel/1234567890123/'])
  })

  it('asks nothing for an address that is not exactly a rebuilt link', async () => {
    web({})
    for (const address of ['https://evil.example/', 'https://www.youtube.com/watch?v=AbCdEfGhI_1&x=words', 'https://youtu.be/AbCdEfGhI_1']) expect(await read(address)).toBeNull()
    expect(asked).toEqual([])
  })
})

describe('LinkPreviews', () => {
  const folders: string[] = []
  const folder = async () => {
    const made = await mkdtemp(join(tmpdir(), 'link-previews-'))
    folders.push(made)
    return join(made, 'link-previews')
  }
  afterEach(async () => { await Promise.all(folders.splice(0).map((made) => rm(made, { recursive: true, force: true }))) })
  const preview = (title: string): LinkPreview => ({ site: 'youtube', title, video: true })
  const link = (n: number) => `https://youtu.be/AbCdEfGh_${String(n).padStart(2, '0')}`

  it('asks the site once for a link however it is written, and shows it after a restart without asking', async () => {
    const at = await folder()
    const site = vi.fn(async (address: string) => preview(address))
    const store = new LinkPreviews({ folder: at, read: site })
    const both = await Promise.all([store.get(`${link(1)}?si=me`), store.get('https://www.youtube.com/watch?v=AbCdEfGh_01&t=9')])
    expect(both[0]).toEqual(both[1])
    expect(await new LinkPreviews({ folder: at, read: site }).get(link(1))).toEqual(both[0])
    expect(site.mock.calls.map(([address]) => address)).toEqual(['https://www.youtube.com/watch?v=AbCdEfGh_01'])
  })

  it('asks nothing for any other address', async () => {
    const site = vi.fn(async () => preview('x'))
    const store = new LinkPreviews({ folder: await folder(), read: site })
    for (const url of ['https://example.com/private', 'http://localhost:3000/', 'not a link']) expect(await store.get(url)).toBeNull()
    expect(site).not.toHaveBeenCalled()
  })

  it('remembers that a link has no preview for a while, then asks again', async () => {
    let now = 1_800_000_000_000
    const site = vi.fn<() => Promise<LinkPreview | null>>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(preview('back'))
    const store = new LinkPreviews({ folder: await folder(), read: site, now: () => now })
    expect(await store.get(link(1))).toBeNull()
    now += LINK_PREVIEW_NONE_MS - 1
    expect(await store.get(link(1))).toBeNull()
    expect(site).toHaveBeenCalledTimes(1)
    now += 1
    expect(await store.get(link(1))).toEqual(preview('back'))
  })

  it('keeps no more than its number', async () => {
    const at = await folder()
    const store = new LinkPreviews({ folder: at, read: async (address) => preview(address), kept: 2 })
    for (const n of [1, 2, 3, 4]) await store.get(link(n))
    expect(await readdir(at)).toHaveLength(2)
  })
})

it('another device asks with the link alone', () => {
  expect(BRIDGE_REMOTE_METHODS['links.preview']).toEqual({ capability: 'read', mutating: false })
  expect(() => validateRemoteParams('links.preview', { url: 'https://youtu.be/AbCdEfGhI_1' })).not.toThrow()
  for (const bad of [{}, { url: '' }, { url: 'x'.repeat(3000) }, { url: 'x', text: 'the whole draft' }]) expect(() => validateRemoteParams('links.preview', bad)).toThrow()
})
