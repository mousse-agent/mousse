import type { NodeId } from '../../shared/net'
import { readStarter, type MessageSender, type Starter, type ThreadSenders } from '../../shared/access'
import { cleanDeviceName } from '../../shared/bridge/deviceName'
import { pairingsOf } from '../bridge/routed/deviceRuns'
import type { MmsProfileServices } from '../MmsProfileServices'
import { senderOf as startedBy } from '../run/delegation/sources'

/** Read from at most this many records of a thread, the newest. */
const RECORDS_MAX = 5_000

/**
 * Who sent the messages of a thread here, for whoever asks: `caller`, another computer, or without it a window of this
 * one. A turn's run says who started it, a waiting message who sent or last edited it, and one that joined a running turn
 * has `run.joined_from` with its id in the run log. Only names are told, and to another computer never a nickname given here.
 */
export function threadSenders(services: MmsProfileServices, threadId: string, caller?: NodeId): ThreadSenders {
  const store = services.runEngine.store.db
  const own = new Set(caller === undefined ? [] : pairingsOf(services, caller))
  const known = new Map<NodeId, MessageSender | undefined>()
  const senderOf = (node: NodeId): MessageSender | undefined => {
    if (own.has(node)) return undefined
    return { device: cleanDeviceName(caller === undefined ? services.peers.name(node, 'another computer') : services.peers.realName(node, 'another computer')) }
  }
  const senders: Record<string, MessageSender> = {}
  const add = (id: string, node: NodeId): void => {
    if (!known.has(node)) known.set(node, senderOf(node))
    const sender = known.get(node)
    if (sender) senders[id] = sender
  }
  type Sent = { id: string; source: string; starter: Starter }
  const runs = store
    .statement("SELECT run_id AS id, source, starter FROM runs WHERE thread_id = ? AND starter != 'unknown' ORDER BY ordinal DESC LIMIT ?")
    .all(threadId, RECORDS_MAX) as unknown as Sent[]
  const waiting = store
    .statement(
      `SELECT message_id AS id, json_extract(payload, '$.source') AS source, json_extract(payload, '$.starter') AS starter FROM queue_messages
       WHERE thread_id = ? AND state != 'consumed' AND json_extract(payload, '$.starter') != 'unknown'`
    )
    .all(threadId) as unknown as Sent[]
  for (const sent of [...runs, ...waiting]) {
    const node = startedBy({ ...sent, starter: readStarter(sent.starter) } as Parameters<typeof startedBy>[0])
    if (node) add(sent.id, node)
  }
  const joined = store
    .statement(
      `SELECT json_extract(payload, '$.message') AS message, json_extract(payload, '$.node') AS node FROM thread_events
       WHERE thread_id = ? AND type = 'run.joined_from' ORDER BY seq DESC LIMIT ?`
    )
    .all(threadId, RECORDS_MAX) as Array<{ message: string | null; node: NodeId | null }>
  for (const { message, node } of joined) if (message && node) add(message, node)
  return { senders }
}
