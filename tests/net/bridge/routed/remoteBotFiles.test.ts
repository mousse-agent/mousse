/**
 * The copies of another computer's bots' files kept here: only real pictures, within their limits (the least recently
 * shown go first), and nothing written back for a bot or a computer dropped while a read or a copy was under way.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RemoteBotFiles, type RemoteFileAsk, type RemoteFilePage } from '../../../../src/mms/bridge/routed/remoteBotFiles'
import type { NodeId } from '../../../../src/shared/net'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'

const NODE = 'n_laptop' as NodeId
const BOT = 'bot-0123456789ab'
const PAGE = 40 * 1024

const sha = (data: Buffer): string => createHash('sha256').update(data).digest('hex')
/** A WebP drawing of `size` bytes, as a newer bot's computer sends one. */
const webp = (size: number, fill = 5): Buffer => {
  const data = Buffer.alloc(size, fill)
  Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8X'), Buffer.from([10, 0, 0, 0, 0, 0, 0, 0, 0xbf, 0x03, 0, 0x7f, 0x02, 0])]).copy(data)
  return data
}
const png = (size: number, fill = 7): Buffer => {
  const data = Buffer.alloc(size, fill)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(data)
  return data
}

describe('the copies of another computer’s bots’ files', () => {
  let dir: string
  let folder: string
  let there: Map<string, { name: string; data: Buffer }>
  let reads: string[]
  /** The bot's computer can be reached: while not, a read is refused at once, as its status gate refuses it, nothing sent. */
  let online: boolean
  /** While set, what a read is refused with before anything is sent (the call's status gate, or a refusal there). */
  let refusal: DomainRpcError | undefined
  /** While set, a read of a first page waits for it. */
  let gate: Promise<void> | undefined
  /** While set, a read of a later page waits for it. */
  let later: Promise<void> | undefined
  /** The bot's computer is a newer one: a picture's first page says its content hash, and it draws pictures smaller. */
  let describes: boolean
  /** What the bot's computer draws of each picture, when asked for one as wide as a box. */
  let drawings: Map<string, Buffer>
  /** What each read asked beyond the page. */
  let asks: Array<RemoteFileAsk | undefined>
  /** Pages being read now, and the most at once. */
  let inFlight: number
  let mostInFlight: number

  beforeEach(() => {
    later = undefined
    dir = mkdtempSync(join(tmpdir(), 'remote-bot-files-'))
    folder = join(dir, 'remote-files')
    there = new Map()
    reads = []
    online = true
    refusal = undefined
    gate = undefined
    describes = false
    drawings = new Map()
    asks = []
    inFlight = 0
    mostInFlight = 0
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const files = (limits: { maxBytes?: number; maxFiles?: number } = {}): RemoteBotFiles =>
    new RemoteBotFiles({
      folder,
      enabled: () => true,
      pictures: async () => {
        if (!online) throw new DomainRpcError('computer_offline', 'Laptop is offline.', { node: NODE, name: 'Laptop' })
        return describes
      },
      ...limits,
      read: async (_node, _botId, ref, offset, _signal, ask): Promise<RemoteFilePage> => {
        asks.push(ask)
        if (!online) throw new DomainRpcError('computer_offline', 'Laptop is offline.', { node: NODE, name: 'Laptop' })
        if (refusal) throw refusal
        reads.push(`${ref}@${offset}`)
        inFlight += 1
        mostInFlight = Math.max(mostInFlight, inFlight)
        try {
          if (offset === 0 && gate) await gate
          if (offset > 0 && later) await later
          await new Promise((resolve) => setTimeout(resolve, 1))
        } finally {
          inFlight -= 1
        }
        const file = there.get(ref)
        if (!file) throw new Error('gone')
        const info = ask?.describe && offset === 0 ? { info: { width: 1, height: 1, hash: sha(file.data) } } : {}
        const drawing = ask?.width ? drawings.get(ref) : undefined
        if (drawing) return { name: file.name, mime: 'image/webp', size: drawing.length, offset, dataB64: drawing.subarray(offset, offset + PAGE).toString('base64'), image: true, ...info, thumb: { width: ask!.width, height: 1, of: sha(file.data) } }
        return { name: file.name, mime: 'image/png', size: file.data.length, offset, dataB64: file.data.subarray(offset, offset + PAGE).toString('base64'), image: true, ...info }
      }
    })
  const kept = (): string[] => (existsSync(join(folder, NODE, BOT)) ? readdirSync(join(folder, NODE, BOT)) : [])

  it('keeps a picture only when its bytes are one, whatever its name says', async () => {
    const cache = files()
    there.set('fake.png', { name: 'fake.png', data: Buffer.from('%PDF-1.7 not a picture') })
    await expect(cache.fetch(NODE, BOT, 'fake.png')).rejects.toMatchObject({ code: 'conflict' })
    expect(kept()).toEqual([])
    there.set('real.png', { name: 'real.png', data: png(100) })
    expect((await cache.fetch(NODE, BOT, 'real.png')).size).toBe(100)
  })

  it('keeps at most so many copies: the least recently shown goes', async () => {
    const cache = files({ maxFiles: 2 })
    for (const ref of ['a.png', 'b.png', 'c.png']) there.set(ref, { name: ref, data: png(100) })
    const a = await cache.fetch(NODE, BOT, 'a.png')
    const b = await cache.fetch(NODE, BOT, 'b.png')
    // Shown again: b is now the least recent.
    await cache.fetch(NODE, BOT, 'a.png')
    await cache.fetch(NODE, BOT, 'c.png')
    expect([existsSync(a.path), existsSync(b.path)]).toEqual([true, false])
    expect(kept()).toHaveLength(2)
  })

  it('keeps at most so many bytes: the least recently shown go', async () => {
    const cache = files({ maxBytes: 250 })
    for (const ref of ['a.png', 'b.png', 'c.png']) there.set(ref, { name: ref, data: png(100) })
    const a = await cache.fetch(NODE, BOT, 'a.png')
    const b = await cache.fetch(NODE, BOT, 'b.png')
    const c = await cache.fetch(NODE, BOT, 'c.png')
    expect([existsSync(a.path), existsSync(b.path), existsSync(c.path)]).toEqual([false, true, true])
  })

  it('removes only what earlier runs left half written, never a copy another read is writing now', async () => {
    // Left by an earlier run.
    const earlier = join(folder, NODE, BOT, 'f'.repeat(32))
    mkdirSync(earlier, { recursive: true })
    writeFileSync(join(earlier, '.tmp-0a1b2c3d-left'), 'half')
    const cache = files()
    there.set('small.png', { name: 'small.png', data: png(100) })
    there.set('large.png', { name: 'large.png', data: png(3 * PAGE) })
    let open!: () => void
    later = new Promise((resolve) => (open = resolve))
    // The large one is part written when the small one is kept, which lists what is kept for the first time.
    const large = cache.fetch(NODE, BOT, 'large.png')
    // Its later pages are asked for together.
    await vi.waitFor(() => expect(reads).toEqual(['large.png@0', 'large.png@40960', 'large.png@81920']))
    await cache.fetch(NODE, BOT, 'small.png')
    expect(existsSync(join(earlier, '.tmp-0a1b2c3d-left'))).toBe(false)
    open()
    const copy = await large
    expect(readFileSync(copy.path).equals(png(3 * PAGE))).toBe(true)
  })

  it('asks for several pages of a large picture at once, and writes them in order', async () => {
    const cache = files()
    // Every page different, so a page written in the wrong place shows.
    const data = png(10 * PAGE + 123)
    for (let at = 8; at < data.length; at++) data[at] = (at * 7) % 251
    there.set('big.png', { name: 'big.png', data })
    const copy = await cache.fetch(NODE, BOT, 'big.png')
    expect(readFileSync(copy.path).equals(data)).toBe(true)
    expect(reads).toHaveLength(11)
    expect(mostInFlight).toBe(4)
  })

  it('stops a read whose file changed between its pages, and keeps nothing', async () => {
    const cache = files()
    there.set('big.png', { name: 'big.png', data: png(5 * PAGE) })
    let open!: () => void
    later = new Promise((resolve) => (open = resolve))
    const fetching = cache.fetch(NODE, BOT, 'big.png')
    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(1))
    there.set('big.png', { name: 'big.png', data: png(6 * PAGE) })
    open()
    await expect(fetching).rejects.toMatchObject({ code: 'conflict' })
    expect(kept().flatMap((place) => readdirSync(join(folder, NODE, BOT, place)))).toEqual([])
  })

  it('answers a copy with the bytes its message names without asking the bot’s computer, after a restart too', async () => {
    const data = png(3 * PAGE)
    there.set('chart.png', { name: 'chart.png', data })
    const first = await files().fetch(NODE, BOT, 'chart.png')
    reads = []
    // A new cache, as after a restart: the copy is read here to compare.
    const again = await files().fetch(NODE, BOT, 'chart.png', undefined, sha(data))
    expect(again.path).toBe(first.path)
    expect(reads).toEqual([])
    // Another hash: the bot's computer is asked.
    await files().fetch(NODE, BOT, 'chart.png', undefined, 'f'.repeat(64))
    expect(reads).toEqual(['chart.png@0'])
  })

  it('reads a picture written again at the same path, the same size and first page, once its computer says its bytes changed', async () => {
    describes = true
    const cache = files()
    const before = png(3 * PAGE, 1)
    there.set('chart.png', { name: 'chart.png', data: before })
    await cache.fetch(NODE, BOT, 'chart.png')
    const after = Buffer.from(before)
    after[after.length - 1] = 9
    there.set('chart.png', { name: 'chart.png', data: after })
    const copy = await cache.fetch(NODE, BOT, 'chart.png', undefined, sha(after))
    expect(readFileSync(copy.path).equals(after)).toBe(true)
    expect(copy.info).toEqual({ width: 1, height: 1, hash: sha(after) })
  })

  // A file that is not a picture, or a picture from an older computer, comes with no content hash: only its size and
  // first page say whether the copy here is it.
  it('reads a file handed again under its name for a newer message, the same size and first page, and only checks it for the same message, after a restart too', async () => {
    const before = png(3 * PAGE, 1)
    there.set('clip.mp4', { name: 'clip.mp4', data: before })
    await files().fetch(NODE, BOT, 'clip.mp4', undefined, undefined, undefined, 'bm_1')
    reads = []
    // A new cache, as after a restart: the copy was read for this message, so its first page is checked and it is kept.
    const same = await files().fetch(NODE, BOT, 'clip.mp4', undefined, undefined, undefined, 'bm_1')
    expect(readFileSync(same.path).equals(before)).toBe(true)
    expect(reads).toEqual(['clip.mp4@0'])

    const after = Buffer.from(before)
    after[after.length - 1] = 9
    there.set('clip.mp4', { name: 'clip.mp4', data: after })
    reads = []
    const cache = files()
    const handed = await cache.fetch(NODE, BOT, 'clip.mp4', undefined, undefined, undefined, 'bm_2')
    expect(readFileSync(handed.path).equals(after)).toBe(true)
    expect(reads).toEqual(['clip.mp4@0', `clip.mp4@${PAGE}`, `clip.mp4@${2 * PAGE}`])
    reads = []
    await cache.fetch(NODE, BOT, 'clip.mp4', undefined, undefined, undefined, 'bm_2')
    expect(reads).toEqual(['clip.mp4@0'])
  })

  it('keeps a copy for a newer message when its computer’s content hash says the bytes are the same', async () => {
    describes = true
    const cache = files()
    there.set('chart.png', { name: 'chart.png', data: png(3 * PAGE, 1) })
    await cache.fetch(NODE, BOT, 'chart.png', undefined, undefined, undefined, 'bm_1')
    reads = []
    await cache.fetch(NODE, BOT, 'chart.png', undefined, undefined, undefined, 'bm_2')
    expect(reads).toEqual(['chart.png@0'])
  })

  it('takes a file just sent from here as the copy of the first message that opens it, and reads it for another', async () => {
    const cache = files()
    const data = png(3 * PAGE, 1)
    const from = join(dir, 'clip.mp4')
    writeFileSync(from, data)
    there.set('attachments/m1/clip.mp4', { name: 'clip.mp4', data })
    await cache.seed(NODE, BOT, 'attachments/m1/clip.mp4', 'clip.mp4', from)
    await cache.fetch(NODE, BOT, 'attachments/m1/clip.mp4', undefined, undefined, undefined, 'bm_1')
    expect(reads).toEqual(['attachments/m1/clip.mp4@0'])
    reads = []
    await cache.fetch(NODE, BOT, 'attachments/m1/clip.mp4', undefined, undefined, undefined, 'bm_2')
    expect(reads).toHaveLength(3)
  })

  it('forgets which message a copy was read for once other bytes replace it, after a restart too', async () => {
    there.set('clip.mp4', { name: 'clip.mp4', data: png(3 * PAGE, 1) })
    await files().fetch(NODE, BOT, 'clip.mp4', undefined, undefined, undefined, 'bm_1')
    // Read for no message (a picture's look, a recheck): other bytes, one page longer.
    const longer = png(4 * PAGE, 1)
    there.set('clip.mp4', { name: 'clip.mp4', data: longer })
    await files().fetch(NODE, BOT, 'clip.mp4')
    // Changed again past its first page, at the same size: the copy here was never checked for message 1.
    const now = Buffer.from(longer)
    now[now.length - 1] = 9
    there.set('clip.mp4', { name: 'clip.mp4', data: now })
    const opened = await files().fetch(NODE, BOT, 'clip.mp4', undefined, undefined, undefined, 'bm_1')
    expect(readFileSync(opened.path).equals(now)).toBe(true)
  })

  it('keeps the copy it has when it can’t forget which message that copy was read for', async () => {
    const before = png(3 * PAGE, 1)
    there.set('clip.mp4', { name: 'clip.mp4', data: before })
    const cache = files()
    const copy = await cache.fetch(NODE, BOT, 'clip.mp4', undefined, undefined, undefined, 'bm_1')
    const record = join(folder, NODE, BOT, 'read-for.json')
    rmSync(record)
    // Nothing can be written there now.
    mkdirSync(join(record, 'blocked'), { recursive: true })
    there.set('clip.mp4', { name: 'clip.mp4', data: png(4 * PAGE, 1) })
    await expect(cache.fetch(NODE, BOT, 'clip.mp4')).rejects.toThrow()
    expect(readFileSync(copy.path).equals(before)).toBe(true)
  })

  it('reads nothing for a read that waited its turn when its bot is dropped meanwhile', async () => {
    there.set('clip.mp4', { name: 'clip.mp4', data: png(3 * PAGE, 1) })
    const cache = files()
    let open!: () => void
    gate = new Promise((resolve) => { open = resolve })
    const running = cache.fetch(NODE, BOT, 'clip.mp4')
    const waiting = cache.fetch(NODE, BOT, 'clip.mp4', undefined, undefined, undefined, 'bm_1')
    await vi.waitFor(() => expect(reads).toEqual(['clip.mp4@0']))
    cache.dropBots(NODE, [BOT])
    open()
    await expect(running).rejects.toThrow()
    await expect(waiting).rejects.toMatchObject({ code: 'bot_not_found' })
    expect(reads).toEqual(['clip.mp4@0'])
    expect(existsSync(join(folder, NODE, BOT))).toBe(false)
  })

  it('joins a read that names no message to the one running, not to one for a message waiting its turn; two for one message are one', async () => {
    there.set('clip.mp4', { name: 'clip.mp4', data: png(3 * PAGE, 1) })
    const cache = files()
    let first!: () => void
    gate = new Promise((resolve) => { first = resolve })
    const running = cache.fetch(NODE, BOT, 'clip.mp4')
    await vi.waitFor(() => expect(reads).toEqual(['clip.mp4@0']))
    const message = cache.fetch(NODE, BOT, 'clip.mp4', undefined, undefined, undefined, 'bm_1')
    const again = cache.fetch(NODE, BOT, 'clip.mp4', undefined, undefined, undefined, 'bm_1')
    const plain = cache.fetch(NODE, BOT, 'clip.mp4')
    // The message's read waits on a first page of its own, held until the end.
    let second!: () => void
    gate = new Promise((resolve) => { second = resolve })
    first()
    await running
    const settled = await Promise.race([plain.then(() => 'joined'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 50))])
    expect(settled).toBe('joined')
    second()
    await Promise.all([message, again])
    // The read that names no message, then one read for message 1: its first page and the rest.
    expect(reads).toEqual(['clip.mp4@0', `clip.mp4@${PAGE}`, `clip.mp4@${2 * PAGE}`, 'clip.mp4@0', `clip.mp4@${PAGE}`, `clip.mp4@${2 * PAGE}`])
  })

  it.each([
    ['drawn as wide as its box', 900],
    ['as the file is', undefined]
  ] as const)('never answers a read for other bytes (the file written again there) with the one under way, %s', async (_how, width) => {
    describes = true
    const cache = files()
    const before = png(3 * PAGE, 1)
    const after = png(3 * PAGE, 2)
    there.set('photo.png', { name: 'photo.png', data: before })
    drawings.set('photo.png', webp(PAGE + 100, 1))
    let rest!: () => void
    later = new Promise((resolve) => { rest = resolve })
    const older = cache.fetch(NODE, BOT, 'photo.png', undefined, sha(before), width).catch(() => undefined)
    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(1))
    // Written again there, and a newer message names its bytes while the older read waits for its next page.
    there.set('photo.png', { name: 'photo.png', data: after })
    drawings.set('photo.png', webp(PAGE + 100, 2))
    const newer = cache.fetch(NODE, BOT, 'photo.png', undefined, sha(after), width)
    rest()
    later = undefined
    await older
    const copy = await newer
    expect(readFileSync(copy.path).equals(width ? drawings.get('photo.png')! : after)).toBe(true)
  })

  it('draws nothing for a read for other bytes that waited its turn when its bot is dropped meanwhile', async () => {
    describes = true
    const cache = files()
    const before = png(3 * PAGE, 1)
    there.set('photo.png', { name: 'photo.png', data: before })
    drawings.set('photo.png', webp(PAGE + 100, 1))
    let open!: () => void
    gate = new Promise((resolve) => { open = resolve })
    const running = cache.fetch(NODE, BOT, 'photo.png', undefined, sha(before), 900)
    await vi.waitFor(() => expect(reads).toEqual(['photo.png@0']))
    const waiting = cache.fetch(NODE, BOT, 'photo.png', undefined, sha(png(3 * PAGE, 2)), 900)
    cache.dropBots(NODE, [BOT])
    open()
    await expect(running).rejects.toThrow()
    await expect(waiting).rejects.toMatchObject({ code: 'bot_not_found' })
    expect(reads).toEqual(['photo.png@0'])
    expect(existsSync(join(folder, NODE, BOT))).toBe(false)
  })

  it('reads a picture drawn as wide as its box from a newer computer, apart from the file’s copy, and shows it again by its message’s hash without asking', async () => {
    describes = true
    const cache = files()
    const data = png(20 * PAGE, 3)
    there.set('photo.png', { name: 'photo.png', data })
    drawings.set('photo.png', webp(PAGE + 100))
    const drawn = await cache.fetch(NODE, BOT, 'photo.png', undefined, sha(data), 900)
    // Two pages of the drawing, not twenty of the file; at the width drawings are made at.
    expect(reads).toEqual(['photo.png@0', `photo.png@${PAGE}`])
    expect(asks[0]).toEqual({ width: 960, describe: true })
    expect(readFileSync(drawn.path).equals(drawings.get('photo.png')!)).toBe(true)
    expect(drawn.path).toMatch(new RegExp(`thumb-960-${sha(data).slice(0, 16)}\\.webp$`))
    reads = []
    // After a restart, by the hash its message gives: nothing asked, and those are the bytes asked for.
    expect(await files().fetch(NODE, BOT, 'photo.png', undefined, sha(data), 900)).toEqual({ path: drawn.path, name: basename(drawn.path), size: drawn.size })
    expect(reads).toEqual([])
    // With that computer away (whether it draws can't be read then) and no copy of the file itself, the drawing still shows.
    online = false
    describes = false
    expect((await files().fetch(NODE, BOT, 'photo.png', undefined, sha(data), 900)).path).toBe(drawn.path)
    online = true
    // The file itself (Save, the preview) is its own copy, read in full.
    const original = await files().fetch(NODE, BOT, 'photo.png', undefined, sha(data))
    expect(readFileSync(original.path).equals(data)).toBe(true)
  })

  it('shows a drawing kept here while its computer is away, for a message that names no hash, and never for other bytes or over a refusal', async () => {
    describes = true
    const data = png(20 * PAGE, 3)
    there.set('photo.png', { name: 'photo.png', data })
    drawings.set('photo.png', webp(PAGE + 100))
    const drawn = await files().fetch(NODE, BOT, 'photo.png', undefined, undefined, 900)
    // Started again (from a bot stream's first page, which names no hash), Bridge on, that computer away, and no copy of
    // the file itself here: the drawing shows.
    online = false
    reads = []
    const again = await files().fetch(NODE, BOT, 'photo.png', undefined, undefined, 900)
    expect([again.path, drawn.kept, again.kept]).toEqual([drawn.path, undefined, true])
    expect(readFileSync(again.path).equals(drawings.get('photo.png')!)).toBe(true)
    expect(reads).toEqual([])
    // A message that names other bytes does not get it.
    await expect(files().fetch(NODE, BOT, 'photo.png', undefined, sha(png(100, 9)), 900)).rejects.toMatchObject({ code: 'computer_offline' })
    // A refusal there is not hidden behind it.
    online = true
    refusal = new DomainRpcError('bot_not_found', 'This bot is gone.')
    await expect(files().fetch(NODE, BOT, 'photo.png', undefined, undefined, 900)).rejects.toMatchObject({ code: 'bot_not_found' })
  })

  it('reads the file itself from an older computer, which is never sent what it does not take, and from one that draws none', async () => {
    const data = png(3 * PAGE)
    there.set('photo.png', { name: 'photo.png', data })
    const older = await files().fetch(NODE, BOT, 'photo.png', undefined, undefined, 900)
    expect(readFileSync(older.path).equals(data)).toBe(true)
    expect(asks.every((ask) => ask === undefined)).toBe(true)
    // A newer one that draws nothing of it (a picture that moves, or small already).
    describes = true
    reads = []
    const plain = await files().fetch(NODE, BOT, 'other.png', undefined, undefined, 900).catch(() => undefined)
    expect(plain).toBeUndefined()
    there.set('small.png', { name: 'small.png', data: png(100) })
    const small = await files().fetch(NODE, BOT, 'small.png', undefined, undefined, 900)
    expect(readFileSync(small.path).equals(png(100))).toBe(true)
  })

  for (const how of ['bot', 'computer'] as const) {
    it(`writes nothing for a ${how} dropped while its file is read`, async () => {
      const cache = files()
      there.set('a.png', { name: 'a.png', data: png(100) })
      let open!: () => void
      gate = new Promise((resolve) => (open = resolve))
      const fetching = cache.fetch(NODE, BOT, 'a.png')
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(reads).toEqual(['a.png@0'])
      if (how === 'bot') cache.dropBots(NODE, [BOT])
      else cache.dropComputer(NODE)
      open()
      await expect(fetching).rejects.toMatchObject({ code: 'bot_not_found' })
      expect(existsSync(join(folder, NODE))).toBe(false)
    })
  }

  it('writes nothing for a bot dropped while a file just sent is copied in', async () => {
    const cache = files()
    const from = join(dir, 'sent.png')
    writeFileSync(from, png(100))
    const seeding = cache.seed(NODE, BOT, 'attachments/m1/sent.png', 'sent.png', from)
    cache.dropBots(NODE, [BOT])
    await seeding
    expect(existsSync(join(folder, NODE, BOT))).toBe(false)
  })

  it('keeps a file whose name ends like a half-written one, and shows it while its computer is away', async () => {
    const cache = files()
    there.set('notes.part', { name: 'notes.part', data: Buffer.from('plain text') })
    const first = await cache.fetch(NODE, BOT, 'notes.part')
    expect(first.name).toBe('notes.part')
    online = false
    reads = []
    // A new cache, as after a restart: the copy is listed from the disk.
    const again = await files().fetch(NODE, BOT, 'notes.part')
    expect(again.path).toBe(first.path)
    expect(reads).toEqual([])
  })

  // Whether the bot's computer can be reached is the read's to say: nothing is asked of the computer before it.
  it.each([
    ['offline', 'computer_offline', true],
    ['still connecting past the wait', 'computer_connecting', true],
    ['cut off for its version', 'computer_needs_update', true],
    ['not answering in time', 'deadline_exceeded', true],
    ['refusing this device', 'computer_forbidden', false]
  ] as const)('a read of a computer %s (%s) answers with the copy kept here: %s', async (_name, code, copied) => {
    const cache = files()
    there.set('photo.png', { name: 'photo.png', data: png(100) })
    const first = await cache.fetch(NODE, BOT, 'photo.png')
    expect(first.kept).toBeUndefined()
    refusal = new DomainRpcError(code, 'refused', { node: NODE, name: 'Laptop' })
    // Said to be the copy kept here, which may be older than the file there.
    if (copied) expect(await cache.fetch(NODE, BOT, 'photo.png')).toMatchObject({ path: first.path, kept: true })
    else await expect(cache.fetch(NODE, BOT, 'photo.png')).rejects.toMatchObject({ code })
  })
})

describe('the copies of pictures from the web another computer’s bots’ messages show', () => {
  const ADDRESS = 'https://example.com/ferry.jpg'
  let dir: string
  /** What the bot's computer keeps of the picture now, and what it draws of it. */
  let kept: Buffer
  let drawn: Buffer | undefined
  let asked: Array<{ messageId: string; offset: number; width?: number }>
  let online: boolean
  /** While set, every read waits for it. */
  let hold: Promise<void> | undefined

  beforeEach(() => {
    hold = undefined
    dir = mkdtempSync(join(tmpdir(), 'remote-web-pictures-'))
    kept = png(100 * 1024, 1)
    drawn = undefined
    asked = []
    online = true
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  /** One profile's copies, in `<profile>/bots/remote-files`, as a fresh start of this computer makes them. */
  const session = (profile = 'profile-a'): RemoteBotFiles => new RemoteBotFiles({
    folder: join(dir, profile, 'bots', 'remote-files'),
    enabled: () => true,
    read: async () => { throw new Error('no files here') },
    readWeb: async (_node, _botId, messageId, src, offset, _signal, width) => {
      asked.push({ messageId, offset, ...(width ? { width } : {}) })
      if (hold) await hold
      if (!online) throw new DomainRpcError('computer_offline', 'Laptop is offline.', { node: NODE, name: 'Laptop' })
      if (src !== ADDRESS) throw new DomainRpcError('image_not_found', 'That message shows no such picture.')
      const bytes = width && drawn ? drawn : kept
      return {
        mime: width && drawn ? 'image/webp' : 'image/png',
        size: bytes.length,
        offset,
        dataB64: bytes.subarray(offset, offset + PAGE).toString('base64'),
        ...(offset === 0 ? { info: { width: 640, height: 480, hash: sha(kept), color: '#336699' } } : {}),
        ...(width && drawn ? { thumb: { width: 480, height: 360, of: sha(kept) } } : {})
      }
    }
  })

  it('keeps it by its hash: a fresh start, or a window opened again, shows the same bytes without asking the bot’s computer', async () => {
    const first = await session().fetchWeb(NODE, BOT, 'm1', ADDRESS, sha(kept))
    expect(readFileSync(first.path).equals(kept)).toBe(true)
    // What the bot's computer says it is: its size and colour, for the box before the bytes.
    expect(first.info).toMatchObject({ width: 640, height: 480, color: '#336699' })
    expect(asked.length).toBe(3)
    asked = []
    // Started again, with the bot's computer away: the copy here by the hash the message gives.
    online = false
    const again = await session().fetchWeb(NODE, BOT, 'm1', ADDRESS, sha(kept))
    expect(again.path).toBe(first.path)
    expect(readFileSync(again.path).equals(kept)).toBe(true)
    expect(asked).toEqual([])
  })

  it('is that message’s picture only: another message, or another address, with the same hash asks the bot’s computer, which checks it', async () => {
    const first = await session().fetchWeb(NODE, BOT, 'm1', ADDRESS, sha(kept))
    asked = []
    // Another reply naming the same hash is not shown these bytes on its own word: the bot's computer is asked.
    online = false
    await expect(session().fetchWeb(NODE, BOT, 'm2', ADDRESS, sha(kept))).rejects.toMatchObject({ code: 'computer_offline' })
    expect(asked).toEqual([{ messageId: 'm2', offset: 0 }])
    // So is the same reply with another address, and that computer refuses an address the message does not show.
    online = true
    asked = []
    await expect(session().fetchWeb(NODE, BOT, 'm1', 'https://example.com/other.jpg', sha(kept))).rejects.toMatchObject({ code: 'image_not_found' })
    expect(asked).toEqual([{ messageId: 'm1', offset: 0 }])
    // Once that computer hands it over for the second message, both are shown from the one copy.
    const second = await session().fetchWeb(NODE, BOT, 'm2', ADDRESS, sha(kept))
    expect(second.path).toBe(first.path)
    asked = []
    online = false
    expect((await session().fetchWeb(NODE, BOT, 'm2', ADDRESS, sha(kept))).path).toBe(first.path)
    expect(asked).toEqual([])
  })

  it('shows one picture two replies read at once from one copy, and remembers it for both', async () => {
    let release!: () => void
    hold = new Promise<void>((resolve) => { release = resolve })
    // One piece each: once let go, both go straight to keeping what they read.
    kept = png(8 * 1024, 4)
    const cache = session()
    const both = Promise.all([cache.fetchWeb(NODE, BOT, 'm1', ADDRESS, undefined), cache.fetchWeb(NODE, BOT, 'm2', ADDRESS, undefined)])
    await vi.waitFor(() => expect(asked.filter((ask) => ask.offset === 0).map((ask) => ask.messageId).sort()).toEqual(['m1', 'm2']))
    // Both reads go on together and finish together.
    release()
    const [first, second] = await both
    expect(second.path).toBe(first.path)
    expect(readFileSync(first.path).equals(kept)).toBe(true)
    // One copy, nothing half written beside it.
    expect(readdirSync(dirname(first.path))).toEqual([basename(first.path)])
    // Both replies show it after a restart, with that computer away.
    hold = undefined
    online = false
    asked = []
    expect((await session().fetchWeb(NODE, BOT, 'm1', ADDRESS, sha(kept))).path).toBe(first.path)
    expect((await session().fetchWeb(NODE, BOT, 'm2', ADDRESS, sha(kept))).path).toBe(first.path)
    expect(asked).toEqual([])
  })

  it('keeps one read first without its hash (a message listed before that computer kept it), and shows it after a restart without asking', async () => {
    const first = await session().fetchWeb(NODE, BOT, 'm1', ADDRESS, undefined, undefined, 600)
    expect(readFileSync(first.path).equals(kept)).toBe(true)
    asked = []
    online = false
    // Started again: the message still gives no hash, or gives the one its bytes have now.
    expect((await session().fetchWeb(NODE, BOT, 'm1', ADDRESS, undefined, undefined, 600)).path).toBe(first.path)
    expect((await session().fetchWeb(NODE, BOT, 'm1', ADDRESS, sha(kept))).path).toBe(first.path)
    expect(asked).toEqual([])
    // A message that now names other bytes asks again.
    await expect(session().fetchWeb(NODE, BOT, 'm1', ADDRESS, sha(png(100 * 1024, 9)))).rejects.toMatchObject({ code: 'computer_offline' })
  })

  it('keeps a drawing by the picture it was drawn from, and the picture itself for when it is opened', async () => {
    drawn = webp(8 * 1024)
    const thumb = await session().fetchWeb(NODE, BOT, 'm1', ADDRESS, sha(kept), undefined, 600)
    expect(thumb.name).toBe(`thumb-640-${sha(kept).slice(0, 16)}.webp`)
    expect(readFileSync(thumb.path).equals(drawn)).toBe(true)
    expect(asked).toEqual([{ messageId: 'm1', offset: 0, width: 640 }])
    asked = []
    online = false
    expect((await session().fetchWeb(NODE, BOT, 'm1', ADDRESS, sha(kept), undefined, 600)).path).toBe(thumb.path)
    expect(asked).toEqual([])
    // Opened: the picture itself is read then, once.
    online = true
    const whole = await session().fetchWeb(NODE, BOT, 'm1', ADDRESS, sha(kept))
    expect(readFileSync(whole.path).equals(kept)).toBe(true)
    expect(asked.every((ask) => ask.width === undefined)).toBe(true)
  })

  it('never keeps bytes under a hash they do not have: a message whose picture changed since asks again', async () => {
    // The message names bytes the bot's computer no longer has (it fetched the picture again since).
    const stale = sha(png(100 * 1024, 9))
    const got = await session().fetchWeb(NODE, BOT, 'm1', ADDRESS, stale)
    expect(readFileSync(got.path).equals(kept)).toBe(true)
    expect(asked.length).toBeGreaterThan(0)
    asked = []
    // The stale hash keeps nothing: asked again, the bot's computer is asked again.
    await session().fetchWeb(NODE, BOT, 'm1', ADDRESS, stale)
    expect(asked.length).toBeGreaterThan(0)
    asked = []
    // The hash the bytes have finds them.
    online = false
    expect((await session().fetchWeb(NODE, BOT, 'm1', ADDRESS, sha(kept))).path).toBe(got.path)
    expect(asked).toEqual([])
  })

  it('is one profile’s, gone with its bot, and never anything but a picture', async () => {
    await session('profile-a').fetchWeb(NODE, BOT, 'm1', ADDRESS, sha(kept))
    asked = []
    // Another profile keeps its own copies.
    await session('profile-b').fetchWeb(NODE, BOT, 'm1', ADDRESS, sha(kept))
    expect(asked.length).toBeGreaterThan(0)
    // A bot lost here takes its copies with it: its pictures are read again, for a message the bot's computer checks.
    const cache = session('profile-a')
    cache.dropBots(NODE, [BOT])
    asked = []
    online = false
    await expect(cache.fetchWeb(NODE, BOT, 'm1', ADDRESS, sha(kept))).rejects.toMatchObject({ code: 'computer_offline' })
    // An SVG, or anything else that is no picture, is not kept.
    online = true
    kept = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="x()"/>')
    await expect(session('profile-c').fetchWeb(NODE, BOT, 'm1', ADDRESS, sha(kept))).rejects.toMatchObject({ code: 'conflict' })
    expect(existsSync(join(dir, 'profile-c', 'bots', 'remote-files', NODE, BOT)) ? readdirSync(join(dir, 'profile-c', 'bots', 'remote-files', NODE, BOT)).flatMap((place) => readdirSync(join(dir, 'profile-c', 'bots', 'remote-files', NODE, BOT, place))) : []).toEqual([])
  })
})
