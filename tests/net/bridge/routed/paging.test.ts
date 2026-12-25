/**
 * A routed read that does not fit one RPC reply is held by the owner and fetched in pages; a long
 * thread is read as its newest part plus pages of older messages, and images load one at a time.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ReplyPages } from '../../../../src/mms/bridge/routed/pages'
import { ROUTED_LARGE_READS_PER_CALLER, ROUTED_PAGES_PER_CALLER, ROUTED_PAGES_TTL_MS, type RoutedReply } from '../../../../src/shared/bridge/routed'
import { cleanup } from '../hub/fixture'
import { repo, routedOwner } from './routedFixture'

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

const MIB = 1024 * 1024
const message = (index: number, content: string, images?: unknown[]) => ({
  id: `m-${index}`,
  role: index % 2 ? ('assistant' as const) : ('user' as const),
  content,
  timestamp: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
  ...(images ? { images } : {})
})

describe('the owner keeps a few paged results for a minute', () => {
  const clock = {
    t: 1_000_000,
    now() {
      return this.t
    }
  }
  const reply = (size: number): RoutedReply => ({ ok: true, result: 'q'.repeat(size) })

  it('holds eight results per computer, pushes out the oldest, and lets each computer fetch only its own', () => {
    clock.t = 1_000_000
    const pages = new ReplyPages(clock)
    const a = 'nod_aaaaaaaaaaaaaaaaaaaaaaaaaa' as never
    const b = 'nod_bbbbbbbbbbbbbbbbbbbbbbbbbb' as never
    const held = Array.from({ length: ROUTED_PAGES_PER_CALLER }, () =>
      pages.hold(a, reply(100_000))
    )
    const other = pages.hold(b, reply(100_000))
    expect(pages.heldCount(a)).toBe(ROUTED_PAGES_PER_CALLER)
    // One result more than it holds pushes out its oldest; another computer's is untouched.
    const fifth = pages.hold(a, reply(100_000))
    expect(pages.heldCount(a)).toBe(ROUTED_PAGES_PER_CALLER)
    expect(pages.page(a, held[0].id, 0)).toBeUndefined()
    expect(pages.page(a, held[1].id, 0)).toBeDefined()
    expect(pages.page(a, fifth.id, 0)).toBeDefined()
    expect(pages.page(b, other.id, 0)).toBeDefined()
    // A computer cannot read another's result, even with its id.
    expect(pages.page(b, fifth.id, 0)).toBeUndefined()
    expect(pages.page(a, other.id, 0)).toBeUndefined()
    // Indexes outside the result are not pages.
    expect(pages.page(a, fifth.id, fifth.pages)).toBeUndefined()
    expect(pages.page(a, fifth.id, -1)).toBeUndefined()
  })

  it('never lets go of a result while it is read whole, for a newer one or for the time it takes', () => {
    clock.t = 1_000_000
    const pages = new ReplyPages(clock)
    const a = 'nod_aaaaaaaaaaaaaaaaaaaaaaaaaa' as never
    // As many of the largest pieces of a file (8 MiB, a third more as text) as there are large reads at once.
    const largest = reply(Math.ceil((8 * MIB) / 3) * 4)
    const reads = Array.from({ length: ROUTED_LARGE_READS_PER_CALLER }, () => pages.read(a, pages.hold(a, largest).id)!)
    expect(() => pages.hold(a, largest)).toThrow(expect.objectContaining({ code: 'rate_limited' }))
    // A slow link takes longer than a result is otherwise kept.
    clock.t += ROUTED_PAGES_TTL_MS + 1
    pages.hold(a, reply(100_000))
    expect(reads.map((read) => read.held())).toEqual(reads.map(() => true))
    reads[0]!.release()
    pages.hold(a, largest)
    expect(reads.map((read) => read.held())).toEqual([false, ...reads.slice(1).map(() => true)])
  })
})

describe('what a computer reads from another at once', () => {
  it('refuses one large read too many as busy, and still answers what opening a thread reads', async () => {
    const { call, ok, thread, f } = await routedOwner()
    const path = repo()
    const { id: threadId } = thread('Files', f.mms.projects.openProject(path).id, path)
    let finish = (): void => undefined
    const slow = new Promise<void>((resolve) => (finish = resolve))
    const reading = vi.spyOn(f.mms.fileService, 'readFileDetails').mockImplementation(async () => {
      await slow
      throw new Error('gone')
    })
    const stuck = Array.from({ length: ROUTED_LARGE_READS_PER_CALLER }, () => call('files.read', { threadId, path: 'a.txt' }))
    try {
      await vi.waitFor(() => expect(reading).toHaveBeenCalledTimes(ROUTED_LARGE_READS_PER_CALLER))
      await expect(call('thread.snapshot', { threadId })).rejects.toMatchObject({ code: 'rate_limited' })
      expect(await ok('thread.snapshot', { threadId, transcript: false })).toMatchObject({ agents: [], tasks: [] })
    } finally {
      finish()
      await Promise.all(stuck)
    }
  }, 60_000)
})

describe('a long thread read from another computer', () => {
  it('gives the newest 16 MiB and pages the older messages, 40 MiB in all, in order and whole', async () => {
    const { ok, thread, f } = await routedOwner()
    const t = thread()
    const all = Array.from({ length: 80 }, (_, index) =>
      message(index, `${index}:`.padEnd(512 * 1024, 'x'))
    )
    f.mms.orchestrator.getOrCreateSession(t.id).messages = all as never

    const snapshot = await ok('thread.snapshot', { threadId: t.id })
    const newest = snapshot.messages as Array<{ id: string; content: string }>
    expect(newest.length).toBeGreaterThan(20)
    expect(newest.length).toBeLessThan(40)
    expect(Buffer.byteLength(JSON.stringify(newest))).toBeLessThanOrEqual(16 * MIB)
    // The newest message is the last one; the snapshot says where the older ones begin.
    expect(newest.at(-1)!.id).toBe('m-79')
    expect(snapshot.earlier).toEqual({ before: newest[0].id, count: 80 - newest.length })

    // Walking back page by page gives every older message once, oldest first.
    let before = (snapshot.earlier as { before: string }).before
    const older: Array<{ id: string; content: string }> = []
    let reads = 0
    for (;;) {
      const page = await ok('thread.messages', { threadId: t.id, before })
      reads += 1
      const messages = page.messages as Array<{ id: string; content: string }>
      expect(messages.length).toBeGreaterThan(0)
      expect(Buffer.byteLength(JSON.stringify(messages))).toBeLessThanOrEqual(8 * MIB)
      older.unshift(...messages)
      if (!page.earlier) break
      expect(page.earlier.count).toBe(80 - newest.length - older.length)
      before = page.earlier.before
      expect(reads).toBeLessThan(10)
    }
    const everything = [...older, ...newest]
    expect(everything.map((m) => m.id)).toEqual(all.map((m) => m.id))
    expect(everything.map((m) => m.content)).toEqual(all.map((m) => m.content))
  }, 180_000)
})

describe('images of a thread read from another computer', () => {
  it('keep their data only for the newest 8 MiB, and an older one comes back from thread.messageImage', async () => {
    const { ok, call, thread, f } = await routedOwner()
    const t = thread()
    const data = (index: number) => `${index}`.padEnd(3 * MIB, 'A')
    f.mms.orchestrator.getOrCreateSession(t.id).messages = Array.from({ length: 4 }, (_, index) =>
      message(index, `with an image ${index}`, [
        { name: `p${index}.png`, mimeType: 'image/png', data: data(index) }
      ])
    ) as never

    const snapshot = await ok('thread.snapshot', { threadId: t.id })
    const images = (
      snapshot.messages as Array<{ images: Array<{ name: string; data?: string }> }>
    ).map((m) => m.images[0])
    // The two newest fit the 8 MiB budget; the two older ones are named but carry no data.
    expect(images.map((image) => image.data !== undefined)).toEqual([false, false, true, true])
    expect(images.map((image) => image.name)).toEqual(['p0.png', 'p1.png', 'p2.png', 'p3.png'])

    const image = await ok('thread.messageImage', { threadId: t.id, messageId: 'm-0', index: 0 })
    expect(image).toEqual({ name: 'p0.png', mimeType: 'image/png', data: data(0) })

    expect(
      await call('thread.messageImage', { threadId: t.id, messageId: 'm-0', index: 1 })
    ).toMatchObject({ ok: false, error: { code: 'image_not_found' } })
    expect(
      await call('thread.messageImage', { threadId: t.id, messageId: 'm-9', index: 0 })
    ).toMatchObject({ ok: false, error: { code: 'image_not_found' } })
    // Exactly one of a message and a queued message is named.
    expect(
      await call('thread.messageImage', {
        threadId: t.id,
        messageId: 'm-0',
        queueItemId: 'q',
        index: 0
      })
    ).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
    expect(await call('thread.messageImage', { threadId: t.id, index: 0 })).toMatchObject({
      ok: false,
      error: { code: 'invalid_params' }
    })
  }, 120_000)
})
