import { randomUUID } from 'node:crypto'
import type { LiveBatch, LiveChange, LivePosition } from '../../../shared/bridge/live'
import type { NodeId } from '../../../shared/net'

/** Data that depends on who reads it; `undefined` leaves the change out for that reader. */
export class ForReader {
  constructor(readonly of: (reader: NodeId) => unknown) {}
}

export interface ChangeOptions {
  /** The text of a reply being written: sent at most every `TEXT_MS`, where any other change goes at once. */
  text?: boolean
  /** The key names something that did not exist before, so a reader from before it is never told it is gone. */
  born?: boolean
  /** The change says the key is gone. */
  gone?: boolean
  /**
   * Keeps the place the key first took in its batch, where any other change goes last: messages stay in the order they
   * were written however often one is updated.
   */
  inPlace?: boolean
  /** What the change weighs against the view's `maxWeight`: a terminal's output counts its characters. */
  weight?: number
}

/** Where a source says what changed. */
export interface LiveSink {
  change(key: string, type: string, data: unknown, options?: ChangeOptions): void
  /** Something that happened: to readers connected now, once, unnumbered. A newer one of the same key replaces it. */
  notice(key: string, type: string, data: unknown): void
  /** What was sent so far can no longer be continued (an undo, an edit, a branch switch): everyone gets the full state. */
  restart(): void
  /** The subject is gone, or cannot be followed any more. */
  fail(error: unknown): void
}

export interface LiveSource {
  watch(sink: LiveSink): () => void
  /** A device reads the view now, or none does any more: a view is kept for a while after its last reader left. */
  reading?(now: boolean): void
  /** Reads ahead what `full` needs, off the event loop. */
  prepare?(): Promise<void>
  /** The whole state, for one reader, built now. */
  full(reader: NodeId): unknown
}

/** What a view needs of someone reading it. */
export interface ViewReader {
  readonly node: NodeId
  /** Something changed. `text`: only the text of a reply being written. */
  wake(text: boolean): void
  notice(key: string, change: LiveChange): void
  end(error: unknown): void
}

interface Entry {
  seq: number
  /** Where the key first entered the log. */
  first: number
  type: string
  data: unknown
  born: boolean
  gone: boolean
  inPlace: boolean
  weight: number
  /** The change as JSON, kept while more than one device reads the view and it is the same for all. */
  json?: string
}

export interface LiveViewLimits {
  /** Changes kept for a reader that is behind; the oldest falls out first. */
  maxChanges: number
  maxWeight: number
}
export const LIVE_VIEW_LIMITS: LiveViewLimits = { maxChanges: 1024, maxWeight: 2 * 1024 * 1024 }

/**
 * One subject other devices follow (a thread, the lists, a terminal, bots), shared by all who read it. It holds the
 * latest change of each key and no state: the full state is built from the source when a reader needs it.
 */
export class LiveView {
  readonly readers = new Set<ViewReader>()
  private run = randomUUID() as string
  private seq = 0
  /** The newest change that fell out of the log: only a reader at or past it can be sent what follows. */
  private floor = 0
  /** The newest change that is more than the text of a reply. */
  private settled = 0
  private weight = 0
  private readonly log = new Map<string, Entry>()
  private readonly stop: () => void

  constructor(
    private readonly source: LiveSource,
    private readonly limits: LiveViewLimits = LIVE_VIEW_LIMITS
  ) {
    this.stop = source.watch({
      change: (key, type, data, options = {}) => this.change(key, type, data, options),
      notice: (key, type, data) => {
        for (const reader of [...this.readers]) {
          if (!(data instanceof ForReader)) reader.notice(key, { type, data })
          else {
            const own = data.of(reader.node)
            if (own !== undefined) reader.notice(key, { type, data: own })
          }
        }
      },
      restart: () => this.restart(),
      fail: (error) => {
        for (const reader of [...this.readers]) reader.end(error)
      }
    })
  }

  join(reader: ViewReader): void {
    this.readers.add(reader)
    if (this.readers.size === 1) this.source.reading?.(true)
  }

  leave(reader: ViewReader): void {
    if (this.readers.delete(reader) && !this.readers.size) this.source.reading?.(false)
  }

  get position(): LivePosition {
    return { run: this.run, seq: this.seq }
  }

  /** Whether a reader at `at` waits only for the text of a reply being written. */
  onlyText(at: LivePosition): boolean {
    return at.run === this.run && this.settled <= at.seq
  }

  isCurrent(at: LivePosition): boolean {
    return at.run === this.run && at.seq === this.seq
  }

  /** Whether what changed after `at` is all still in the log. */
  private follows(at: LivePosition | undefined): at is LivePosition {
    return !!at && at.run === this.run && at.seq >= this.floor && at.seq <= this.seq
  }

  /** What a reader at `at` is sent now, as one unit: what changed since, or everything. */
  async batch(reader: NodeId, at: LivePosition | undefined): Promise<{ batch: LiveBatch; json: string }> {
    if (!this.follows(at)) {
      await this.source.prepare?.()
      // Read in one step with its number, so nothing falls between the state and the changes after it. The number is
      // taken last: a source may first say what waited to be told (`ListsSource`), and the state holds that too.
      const full = this.source.full(reader)
      return { batch: { at: this.position, full }, json: JSON.stringify(full) }
    }
    const entries: Entry[] = []
    // Newest last in the log, so the walk stops at the first one the reader has.
    for (const entry of [...this.log.values()].reverse()) {
      if (entry.seq <= at.seq) break
      if (entry.gone && entry.born && entry.first > at.seq) continue
      entries.push(entry)
    }
    entries.reverse()
    const place = (entry: Entry): number => (entry.inPlace ? entry.first : entry.seq)
    entries.sort((a, b) => place(a) - place(b))
    const changes: LiveChange[] = []
    const json: string[] = []
    for (const entry of entries) {
      const own = entry.data instanceof ForReader
      const data = own ? (entry.data as ForReader).of(reader) : entry.data
      if (own && data === undefined) continue
      const change: LiveChange = { type: entry.type, data }
      const text = entry.json ?? JSON.stringify(change)
      if (!own && this.readers.size > 1) entry.json = text
      changes.push(change)
      json.push(text)
    }
    return { batch: { at: this.position, changes }, json: `[${json.join(',')}]` }
  }

  private change(key: string, type: string, data: unknown, options: ChangeOptions): void {
    const prior = this.log.get(key)
    this.seq += 1
    const entry: Entry = {
      seq: this.seq,
      first: prior?.first ?? this.seq,
      type,
      data,
      born: prior ? prior.born : options.born === true,
      gone: options.gone === true,
      inPlace: options.inPlace === true,
      weight: options.weight ?? 0
    }
    this.log.delete(key)
    this.log.set(key, entry)
    this.weight += entry.weight - (prior?.weight ?? 0)
    for (const [oldest, dropped] of this.log) {
      if (this.log.size <= this.limits.maxChanges && this.weight <= this.limits.maxWeight) break
      this.log.delete(oldest)
      this.weight -= dropped.weight
      this.floor = dropped.seq
    }
    if (!options.text) this.settled = this.seq
    for (const reader of [...this.readers]) reader.wake(options.text === true)
  }

  private restart(): void {
    this.run = randomUUID()
    this.log.clear()
    this.weight = 0
    this.floor = this.seq
    this.settled = this.seq
    for (const reader of [...this.readers]) reader.wake(false)
  }

  close(): void {
    this.stop()
    for (const reader of [...this.readers]) {
      reader.end(undefined)
      this.leave(reader)
    }
    this.log.clear()
  }
}
