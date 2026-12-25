import { createHash, randomUUID } from 'node:crypto'
import { NetError, type NodeId } from '../../../shared/net'
import { busyError } from '../../../shared/net/busy'
import {
  ROUTED_PAGES_CALLER_BYTES,
  ROUTED_REPLY_READS_PER_CALLER,
  ROUTED_PAGES_PER_CALLER,
  ROUTED_PAGES_TTL_MS,
  ROUTED_PAGE_BYTES,
  isRoutedReply,
  type RoutedPage,
  type RoutedPaged,
  type RoutedReply
} from '../../../shared/bridge/routed'
import type { Clock } from '../../net/contracts'

/** Every caller's held results together; a busy owner never keeps more than this for readers. */
const ALL_CALLERS_BYTES = 128 * 1024 * 1024

interface Held {
  caller: NodeId
  bytes: Buffer
  expiresAt: number
}

/**
 * Results of routed reads that did not fit one RPC reply. The owner serializes the reply once,
 * keeps it in memory (a read leaves nothing on disk) for a minute, and the caller fetches it in
 * pages with `routed.page`. Each caller holds at most eight results and 36 MiB; a newer result
 * pushes out its oldest that is not being read, so a caller that walks away cannot block itself.
 */
export class ReplyPages {
  private readonly held = new Map<string, Held>()
  private total = 0
  constructor(private readonly clock: Pick<Clock, 'now'>) {}

  /** Keeps `reply` for `caller` and says how to fetch it. */
  hold(caller: NodeId, reply: unknown): RoutedPaged {
    const bytes = Buffer.from(JSON.stringify(reply))
    if (bytes.length > ROUTED_PAGES_CALLER_BYTES) throw new NetError('too_large')
    this.expire()
    const mine = (): Held[] => [...this.held.values()].filter((entry) => entry.caller === caller)
    // A result let go while a whole read still has it (`read`) counts until that read ends.
    const kept = [...this.reads.values()].reduce((sum, read) => sum + (read.dropped && read.caller === caller ? read.bytes : 0), 0)
    // The oldest gives way, but never one being read whole: letting go of it frees nothing until that read ends, and
    // cuts the read off.
    const giveWay = (limit: string, value: number, of: (entry: Held) => boolean): void => {
      const oldest = [...this.held].find(([id, entry]) => of(entry) && !this.reads.has(id))
      if (!oldest) throw busyError({ limit, value, side: 'this_computer' })
      this.drop(oldest[0])
    }
    while (
      mine().length >= ROUTED_PAGES_PER_CALLER ||
      mine().reduce((sum, entry) => sum + entry.bytes.length, kept) + bytes.length > ROUTED_PAGES_CALLER_BYTES
    )
      giveWay('routedPagesCallerBytes', ROUTED_PAGES_CALLER_BYTES, (entry) => entry.caller === caller)
    while (this.total + bytes.length > ALL_CALLERS_BYTES) giveWay('routedPagesAllBytes', ALL_CALLERS_BYTES, () => true)
    const id = randomUUID()
    this.held.set(id, { caller, bytes, expiresAt: this.clock.now() + ROUTED_PAGES_TTL_MS })
    this.total += bytes.length
    return {
      id,
      bytes: bytes.length,
      pages: Math.max(1, Math.ceil(bytes.length / ROUTED_PAGE_BYTES)),
      sha256: createHash('sha256').update(bytes).digest('hex')
    }
  }

  /** One page of a result `caller` holds; absent when it expired, was pushed out or is another caller's. */
  page(caller: NodeId, id: string, index: number): RoutedPage | undefined {
    this.expire()
    const entry = this.held.get(id)
    if (!entry || entry.caller !== caller) return undefined
    const start = index * ROUTED_PAGE_BYTES
    if (!Number.isSafeInteger(index) || index < 0 || start >= Math.max(1, entry.bytes.length))
      return undefined
    return {
      index,
      data: entry.bytes.subarray(start, start + ROUTED_PAGE_BYTES).toString('base64')
    }
  }

  /**
   * The whole of a result `caller` holds, as the bytes its pages are cut from, for one read on the bulk lane
   * (`mousse.blob` `{ t: 'reply' }`); absent as `page` is. It stays held until it expires or is pushed out, so a read
   * cut short can be made again, or in pages.
   */
  whole(caller: NodeId, id: string): Buffer | undefined {
    this.expire()
    const entry = this.held.get(id)
    return entry && entry.caller === caller ? entry.bytes : undefined
  }

  /**
   * One read of a result `caller` holds, whole (`whole`), for a stream on the bulk lane: `held()` says whether it is
   * still held as it was, and `release()` ends the read. A caller has at most `ROUTED_REPLY_READS_PER_CALLER` under way;
   * one more is refused busy (it reads in pages). The bytes of a read stay in memory until it ends, held or not, and stay
   * counted in the caller's 36 MiB and the computer's total until then: a newer result that does not fit is refused busy.
   */
  read(caller: NodeId, id: string): { bytes: Buffer; held(): boolean; release(): void } | undefined {
    const bytes = this.whole(caller, id)
    if (!bytes) return undefined
    const under = this.reading.get(caller) ?? 0
    if (under >= ROUTED_REPLY_READS_PER_CALLER)
      throw busyError({ limit: 'routedReplyReadsPerCaller', value: ROUTED_REPLY_READS_PER_CALLER, side: 'this_computer' })
    this.reading.set(caller, under + 1)
    const pin = this.reads.get(id) ?? { caller, bytes: bytes.length, count: 0, dropped: false }
    pin.count += 1
    this.reads.set(id, pin)
    let released = false
    return {
      bytes,
      held: () => this.whole(caller, id) === bytes,
      release: () => {
        if (released) return
        released = true
        const left = (this.reading.get(caller) ?? 1) - 1
        if (left > 0) this.reading.set(caller, left)
        else this.reading.delete(caller)
        pin.count -= 1
        if (pin.count > 0) return
        this.reads.delete(id)
        if (pin.dropped) this.total -= pin.bytes
      }
    }
  }
  private readonly reading = new Map<NodeId, number>()
  /** Results with whole reads under way: their bytes stay in memory, and counted, until the last read ends. */
  private readonly reads = new Map<string, { caller: NodeId; bytes: number; count: number; dropped: boolean }>()

  /** Bytes held for readers, a result being read whole after it was let go included. */
  heldBytes(): number {
    return this.total
  }

  /** The caller is gone (blocked, or its session ended): what it held goes with it. */
  dropCaller(caller: NodeId): void {
    for (const [id, entry] of [...this.held]) if (entry.caller === caller) this.drop(id)
  }

  /** What devices may read changed for more than one: every held result goes. */
  dropAll(): void {
    for (const id of [...this.held.keys()]) this.drop(id)
  }

  /** The computers that have a result waiting. */
  callers(): NodeId[] {
    this.expire()
    return [...new Set([...this.held.values()].map((entry) => entry.caller))]
  }

  heldCount(caller?: NodeId): number {
    this.expire()
    return [...this.held.values()].filter((entry) => !caller || entry.caller === caller).length
  }

  /** A result being read whole is held until that read ends, however slow the link. */
  private expire(): void {
    const now = this.clock.now()
    for (const [id, entry] of [...this.held]) if (entry.expiresAt <= now && !this.reads.has(id)) this.drop(id)
  }
  private drop(id: string): void {
    const entry = this.held.get(id)
    if (!entry) return
    this.held.delete(id)
    const pin = this.reads.get(id)
    // Still being read whole: its bytes stay counted until that read ends.
    if (pin) pin.dropped = true
    else this.total -= entry.bytes.length
  }
}

/** Options for fetching paged reply parts or falling back from a whole-reply read. */
export interface PagedReplyOptions {
  /** Maximum page RPCs in flight at once (default 4). */
  concurrency?: number
  signal?: AbortSignal
  /** Called when a whole-reply bulk read fails and reading falls back to pages. */
  onWholeFallback?: (error: unknown) => void
}

const DEFAULT_PAGE_CONCURRENCY = 4

function isTerminalReadError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (error instanceof NetError && (error.code === 'cancelled' || error.code === 'deadline_exceeded')) return true
  return error instanceof Error && error.name === 'AbortError'
}

/** `reassemblePages`, for a routed reply. */
export async function reassemblePagedReply(...args: Parameters<typeof reassemblePages>): Promise<RoutedReply> {
  return routedReplyOf(await reassemblePages(...args))
}

/**
 * Puts a paged answer back together: fetches every page with `fetchPage` (up to `concurrency` in
 * flight, preserving order), checks the length and the hash, and returns the value the owner held.
 * A failure is thrown, never a partial value.
 */
export async function reassemblePages(
  paged: RoutedPaged,
  fetchPage: (id: string, index: number, signal?: AbortSignal) => Promise<RoutedPage>,
  options?: Pick<PagedReplyOptions, 'concurrency' | 'signal'>
): Promise<unknown> {
  const parts: Buffer[] = new Array(paged.pages)
  const limit = Math.max(1, Math.min(paged.pages || 1, Math.floor(options?.concurrency ?? DEFAULT_PAGE_CONCURRENCY)))
  const parentSignal = options?.signal
  const siblingController = new AbortController()
  let nextIndex = 0
  let received = 0
  let failed = false

  return new Promise<unknown>((resolve, reject) => {
    const onParentAbort = (): void => failWith(new NetError('cancelled'))
    const cleanup = (): void => {
      parentSignal?.removeEventListener('abort', onParentAbort)
    }
    const failWith = (error: unknown): void => {
      if (failed) return
      failed = true
      cleanup()
      siblingController.abort(error)
      reject(error)
    }

    if (parentSignal?.aborted) {
      failWith(new NetError('cancelled'))
      return
    }
    parentSignal?.addEventListener('abort', onParentAbort, { once: true })

    const worker = async (): Promise<void> => {
      for (;;) {
        if (failed) return
        if (parentSignal?.aborted) {
          failWith(new NetError('cancelled'))
          return
        }
        const index = nextIndex++
        if (index >= paged.pages) return
        try {
          const page = await fetchPage(paged.id, index, siblingController.signal)
          if (failed) return
          if (page.index !== index) throw new NetError('bad_request', 'A page came out of order.')
          const bytes = Buffer.from(page.data, 'base64')
          received += bytes.length
          if (received > paged.bytes) throw new NetError('bad_request', 'A paged reply is too long.')
          parts[index] = bytes
        } catch (error) {
          failWith(error)
          return
        }
      }
    }

    void Promise.all(Array.from({ length: limit }, worker)).then(() => {
      if (failed) return
      cleanup()
      try {
        if (received !== paged.bytes) throw new NetError('bad_request', 'A paged reply is too short.')
        resolve(wholePaged(paged, Buffer.concat(parts)))
      } catch (error) {
        reject(error)
      }
    })
  })
}

/** The value a paged answer's bytes hold, read whole (`ReplyPages.whole`) or put together from its pages: checked against its length and hash. */
function wholePaged(paged: RoutedPaged, whole: Uint8Array): unknown {
  if (whole.byteLength !== paged.bytes) throw new NetError('bad_request', 'A paged reply has the wrong length.')
  const bytes = Buffer.from(whole.buffer, whole.byteOffset, whole.byteLength)
  if (createHash('sha256').update(bytes).digest('hex') !== paged.sha256)
    throw new NetError('bad_request', 'A paged reply does not match its hash.')
  try {
    return JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new NetError('bad_request', 'A paged reply is not a reply.')
  }
}
function routedReplyOf(reply: unknown): RoutedReply {
  if (!isRoutedReply(reply)) throw new NetError('bad_request', 'A paged reply is not a reply.')
  return reply
}

/**
 * A paged reply read whole on the bulk lane when the owner serves that (`readWhole`, from `net.info`'s `replyBlob`), else
 * page by page. A whole read that fails for any reason except cancel or deadline expiry is read in pages: an owner that
 * turned out not to serve it, or a stream cut short, still answers, and one no longer held is refused `page_expired` as
 * pages are.
 */
export async function readPagedReply(
  paged: RoutedPaged,
  fetchPage: (id: string, index: number, signal?: AbortSignal) => Promise<RoutedPage>,
  readWhole?: (paged: RoutedPaged) => Promise<Uint8Array>,
  options?: PagedReplyOptions
): Promise<RoutedReply> {
  if (readWhole) {
    let bytes: Uint8Array | undefined
    try {
      bytes = await readWhole(paged)
    } catch (error) {
      if (isTerminalReadError(error, options?.signal)) throw error
      options?.onWholeFallback?.(error)
    }
    if (bytes) return routedReplyOf(wholePaged(paged, bytes))
  }
  return reassemblePagedReply(paged, fetchPage, options)
}
