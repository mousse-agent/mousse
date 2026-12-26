import { subjectKey, type LivePosition, type LiveSubject } from '../../../shared/bridge/live'
import { NetError, type NodeId } from '../../../shared/net'
import type { Channel } from '../../netEngine/session/transport'
import { LiveView, LIVE_VIEW_LIMITS, type LiveSource, type LiveViewLimits } from './LiveView'
import type { LiveReaders } from './reader'
import { ViewStream } from './ViewStream'

/** A view nobody reads is kept this long, so a device whose connection dropped continues where it was. */
const IDLE_MS = 10 * 60_000
/** How long a device whose connection dropped may take to read a view again before it counts as having left it. */
const BACK_MS = 10_000
/** The same for one that let go of a view: it may open it again at once, as over another path. */
const LEFT_MS = 300
/** Views nobody reads kept at most; the one let go longest ago goes first. */
const IDLE_MAX = 32

export interface LiveViewsOptions {
  /**
   * Where a subject comes from, and `key`, which views of it share one: every device reads the same view unless what a
   * row says depends on the reader throughout (bots).
   */
  source(subject: LiveSubject, reader: NodeId): { source: LiveSource; key?: string; limits?: Partial<LiveViewLimits> }
  /** Who reads, once people have levels: anyone who isn't Full gets views of their own. Absent: every device is Full. */
  readers?: LiveReaders
  /** What only takes time to find out: whether a terminal belongs to the thread it is named with. */
  admit?(subject: LiveSubject, reader: NodeId): Promise<void>
  /** `reader` left the subject: it let go of it, or its connection dropped and it did not come back. */
  left?(subject: LiveSubject, reader: NodeId): void
  idleMs?: number
  backMs?: number
}

interface Held {
  view: LiveView
  idle?: ReturnType<typeof setTimeout>
}

/** The live views of this computer that its user's other devices read. */
export class LiveViews {
  private readonly views = new Map<string, Held>()
  private readonly streams = new Map<ViewStream, { subject: LiveSubject; reader: NodeId }>()
  /** What devices let go of, or lost, and may still come back to. */
  private readonly leaving = new Map<string, ReturnType<typeof setTimeout>>()
  private closed = false

  constructor(private readonly options: LiveViewsOptions) {}

  /**
   * Serves `subject` to `reader` on `channel` from `after`. `may` throws unless the device may read the subject now, on
   * the connection it asked on: its pairing, its access here, and that the subject is one it may see.
   */
  async open(
    subject: LiveSubject,
    reader: NodeId,
    channel: Channel,
    after: LivePosition | undefined,
    may: () => void
  ): Promise<void> {
    const { readers } = this.options
    const person = readers?.personOf(reader)
    const scope = JSON.stringify([person?.id, person?.level, person?.projects])
    const check = (): void => {
      if (this.closed) throw new NetError('peer_offline')
      may()
      if (!readers || !person) return
      // What the person may do here changed: the device asks again, and gets the whole state of what it may read then.
      const now = readers.personOf(reader)
      if (JSON.stringify([now.id, now.level, now.projects]) !== scope) throw new NetError('cancelled')
      if (now.level !== 'full') readers.check(now, subject)
    }
    check()
    if (this.options.admit) {
      await this.options.admit(subject, reader)
      check()
    }
    if (!channel.isOpen()) return
    const limited = person && person.level !== 'full' ? person : undefined
    const { source, key: shared, limits } = limited
      ? { source: readers!.source(limited, subject), key: `${scope}\n${subjectKey(subject)}` }
      : this.options.source(subject, reader)
    const key = shared ?? subjectKey(subject)
    let held = this.views.get(key)
    if (!held) this.views.set(key, (held = { view: new LiveView(source, { ...LIVE_VIEW_LIMITS, ...limits }) }))
    if (held.idle) clearTimeout(held.idle)
    held.idle = undefined
    const stream: ViewStream = new ViewStream({
      view: held.view,
      channel,
      reader,
      // Where a reader stopped doesn't count: they may see less now, and are given the whole state.
      ...(after && !limited ? { after } : {}),
      check,
      gone: (dropped) => {
        this.streams.delete(stream)
        if (!limited) this.letGo(key, held)
        else if (!held.view.readers.size) this.drop(key, held)
        if (this.options.left) this.leaves(subject, reader, dropped ? undefined : LEFT_MS)
      }
    })
    this.streams.set(stream, { subject, reader })
    stream.start()
  }

  /**
   * Every stream that may no longer be read ends now, not with its next change. `narrowed`: what a device may read
   * changed, so a batch on its way is not finished either.
   */
  recheck(narrowed: boolean): void {
    for (const stream of [...this.streams.keys()]) stream.recheck(narrowed)
  }

  /** `reader` left `subject` unless it reads it within `ms`. */
  leaves(subject: LiveSubject, reader: NodeId, ms = this.options.backMs ?? BACK_MS): void {
    const key = `${reader}\n${subjectKey(subject)}`
    clearTimeout(this.leaving.get(key))
    const timer = setTimeout(() => {
      this.leaving.delete(key)
      if (!this.readBy(reader).some((read) => subjectKey(read) === subjectKey(subject))) this.options.left?.(subject, reader)
    }, ms)
    timer.unref?.()
    this.leaving.set(key, timer)
  }

  /** What `reader` reads now. */
  readBy(reader: NodeId): LiveSubject[] {
    return [...this.streams.values()].filter((stream) => stream.reader === reader).map((stream) => stream.subject)
  }

  /** How many devices read something now. */
  readers(): number {
    return new Set([...this.streams.values()].map((stream) => stream.reader)).size
  }

  private letGo(key: string, held: Held): void {
    if (held.view.readers.size || held.idle || this.views.get(key) !== held) return
    held.idle = setTimeout(() => this.drop(key, held), this.options.idleMs ?? IDLE_MS)
    held.idle.unref?.()
    // Moved to the end: the first idle one is the one let go longest ago.
    this.views.delete(key)
    this.views.set(key, held)
    const idle = [...this.views].filter(([, view]) => view.idle)
    if (idle.length > IDLE_MAX) this.drop(...idle[0]!)
  }

  private drop(key: string, held: Held): void {
    if (held.idle) clearTimeout(held.idle)
    if (this.views.get(key) === held) this.views.delete(key)
    held.view.close()
  }

  close(): void {
    this.closed = true
    for (const stream of [...this.streams.keys()]) stream.end(new NetError('peer_offline'))
    for (const [key, held] of [...this.views]) this.drop(key, held)
  }
}
