/**
 * The copies of another computer's bots' files kept here: only real pictures, within their limits (the least recently
 * shown go first), and nothing written back for a bot or a computer dropped while a read or a copy was under way.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RemoteBotFiles, type RemoteFileAsk, type RemoteFilePage } from '../../../../src/mms/bridge/routed/remoteBotFiles'
import type { NodeId } from '../../../../src/shared/net'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'

const NODE = 'n_laptop' as NodeId
const BOT = 'bot-0123456789ab'
const PAGE = 40 * 1024

const sha = (data: Buffer): string => createHash('sha256').update(data).digest('hex')
/** A WebP drawing of `size` bytes, as a newer bot's computer sends one. */
const webp = (size: number): Buffer => {
  const data = Buffer.alloc(size, 5)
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
      pictures: async () => describes,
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
    // After a restart, by the hash its message gives: nothing asked.
    expect((await files().fetch(NODE, BOT, 'photo.png', undefined, sha(data), 900)).path).toBe(drawn.path)
    expect(reads).toEqual([])
    // The file itself (Save, the preview) is its own copy, read in full.
    const original = await files().fetch(NODE, BOT, 'photo.png', undefined, sha(data))
    expect(readFileSync(original.path).equals(data)).toBe(true)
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
    refusal = new DomainRpcError(code, 'refused', { node: NODE, name: 'Laptop' })
    if (copied) expect((await cache.fetch(NODE, BOT, 'photo.png')).path).toBe(first.path)
    else await expect(cache.fetch(NODE, BOT, 'photo.png')).rejects.toMatchObject({ code })
  })
})
