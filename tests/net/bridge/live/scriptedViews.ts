/** `RoutedClient.follow` for tests: the reader is the real one, and the test says what each view it opens is sent. */
import type { LiveChange, LivePosition, LiveSubject } from '../../../../src/shared/bridge/live'
import { LiveReader, type LiveReaderOptions } from '../../../../src/shared/bridge/liveReader'
import { NetError, type NetErrorCode, type NodeId } from '../../../../src/shared/net'

export class ScriptedView {
  closed = false
  private seq = 0
  constructor(
    readonly node: NodeId,
    readonly subject: LiveSubject,
    /** What the reader said it had when it opened the view. */
    readonly after: LivePosition | undefined,
    private readonly handlers: Parameters<LiveReaderOptions['open']>[0],
    private readonly run: string
  ) {
    this.seq = after?.seq ?? 0
  }
  full(full: unknown): void {
    this.handlers.batch({ at: { run: this.run, seq: ++this.seq }, full })
  }
  changes(...changes: Array<[type: string, data: unknown]>): void {
    this.handlers.batch({
      at: { run: this.run, seq: (this.seq += changes.length) },
      changes: changes.map(([type, data]): LiveChange => ({ type, data }))
    })
  }
  notice(type: string, data: unknown): void {
    this.handlers.notice({ type, data })
  }
  end(code: NetErrorCode): void {
    this.handlers.ended(new NetError(code))
  }
}

export function scriptedViews(isOnline: (node: NodeId) => boolean = () => true) {
  const opened: ScriptedView[] = []
  const readers = new Map<LiveReader, NodeId>()
  const refusals: unknown[] = []
  return {
    opened,
    /** The next views to be opened fail with these, in order. */
    refusals,
    statusChanged(node: NodeId): void {
      for (const [reader, of] of [...readers]) if (of === node) reader.statusChanged()
    },
    follow(node: NodeId, subject: LiveSubject, on: Pick<LiveReaderOptions, 'apply' | 'notice' | 'changed'>): LiveReader {
      const reader: LiveReader = new LiveReader({
        ...on,
        online: () => isOnline(node),
        open: async (handlers) => {
          if (refusals.length) throw refusals.shift()
          const after = handlers.after()
          const view = new ScriptedView(node, subject, after, handlers, after?.run ?? `run-${opened.length}`)
          opened.push(view)
          return { close: () => void (view.closed = true) }
        },
        closed: () => void readers.delete(reader)
      })
      readers.set(reader, node)
      reader.start()
      return reader
    }
  }
}
