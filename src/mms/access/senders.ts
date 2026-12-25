import type { NodeId } from '../../shared/net'
import { ME, type Starter } from '../../shared/accessByPerson'
import { cleanDeviceName } from '../../shared/bridge/deviceName'
import type { MessageSender, ThreadSenders } from '../../shared/people'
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
  const people = services.net.openedRuntime()?.people
  const store = services.runEngine.store.db
  const asker = caller === undefined ? ME : people?.personOf(caller).id
  const own = new Set(caller === undefined ? [] : pairingsOf(services, caller))
  const known = new Map<NodeId, MessageSender | undefined>()
  const senderOf = (node: NodeId): MessageSender | undefined => {
    if (own.has(node)) return undefined
    const person = people?.personOf(node)
    const name = caller === undefined ? services.peers.name(node, 'another computer') : services.peers.realName(node, 'another computer')
    // One nobody has placed is named by the device alone.
    const theirs = person && person.id !== asker && person.id !== ME && person.id !== node
    return { device: cleanDeviceName(name), ...(theirs ? { person: person.name } : {}) }
  }
  // Somebody else's computer asks: what was sent on this one is not theirs.
  const here: MessageSender | undefined = asker === ME ? undefined : { device: cleanDeviceName(services.netEngine.ownName()) }
  const senders: Record<string, MessageSender> = {}
  const add = (id: string, node: unknown): void => {
    if (typeof node === 'string' && !known.has(node as NodeId)) known.set(node as NodeId, senderOf(node as NodeId))
    const sender = typeof node === 'string' ? known.get(node as NodeId) : here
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
    const node = startedBy(sent as Parameters<typeof startedBy>[0])
    if (node) add(sent.id, node)
    else if (here && sent.starter === 'local' && (sent.source === 'gui' || sent.source === 'cli')) add(sent.id, null)
  }
  const joined = store
    .statement(
      `SELECT json_extract(payload, '$.message') AS message, json_extract(payload, '$.node') AS node FROM thread_events
       WHERE thread_id = ? AND type = 'run.joined_from' ORDER BY seq DESC LIMIT ?`
    )
    .all(threadId, RECORDS_MAX) as Array<{ message: string | null; node: string | null }>
  for (const { message, node } of joined) if (message) add(message, node)
  return { senders }
}
