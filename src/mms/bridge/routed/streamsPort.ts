import type { StreamId } from '../../../shared/net'
import { privateRecordSubject, type PrivateSpec } from '../remote/privateStreams'
import type { ThreadStreamAdapter } from '../remote/ThreadStreamAdapter'
import type { RoutedStreamRequest, RoutedStreamsPort } from './OwnerRoutes'
import { botTerminalOwner } from '../../../shared/bots/personal/terminal'

/** A stream's subject: the thread, or a terminal as `<owner>:<ptyId>` (its thread, or its bot's `botTerminalOwner`). */
function subjectOf(request: RoutedStreamRequest): string {
  if (request.kind === 'thread') return request.threadId!
  if (request.kind !== 'terminal') return ''
  const owner = request.botId !== undefined ? botTerminalOwner(request.botId) : request.threadId
  return `${owner}:${request.ptyId}`
}

/**
 * The private streams of the thread display adapter, as the routed API opens them. A stream is bound
 * to the computer that asked, so the request names only what it is about (a thread, a terminal).
 */
export function routedStreamsPort(
  threads: Pick<ThreadStreamAdapter, 'openPrivateWarm' | 'privateHead' | 'closePrivate'> & {
    store: Pick<ThreadStreamAdapter['store'], 'head'>
  },
  /** A stream the close ended while its reader may still be subscribed: the reader is told it ended. */
  ended?: (stream: StreamId) => void
): RoutedStreamsPort {
  return {
    open: async (caller, request, stillAllowed) => {
      const spec: PrivateSpec = {
        reader: caller,
        kind: request.kind,
        subject: subjectOf(request)
      }
      // A thread not open yet reads its transcript off the event loop first; the caller's checks run again after.
      const descriptor = await threads.openPrivateWarm(spec, stillAllowed)
      return {
        descriptor,
        head: threads.store.head(descriptor.id),
        kind: request.kind,
        subject: privateRecordSubject(spec)
      }
    },
    close: (caller, request) => {
      const closed = threads.closePrivate({
        reader: caller,
        kind: request.kind,
        subject: subjectOf(request)
      })
      if (ended) for (const stream of closed) ended(stream)
    },
    head: (caller, threadId) => threads.privateHead(caller, threadId)
  }
}
