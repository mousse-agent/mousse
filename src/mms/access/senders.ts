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
 * one. A turn's run says who started it; a message that joined a running turn has `run.joined_from` with its id in the run
 * log. Only names are told, and to another computer never a nickname given here.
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
  const runs = store
    .statement("SELECT run_id, source, starter FROM runs WHERE thread_id = ? AND starter != 'unknown' ORDER BY ordinal DESC LIMIT ?")
    .all(threadId, RECORDS_MAX) as Array<{ run_id: string; source: string; starter: Starter }>
  for (const run of runs) {
    const node = startedBy(run)
    if (node) add(run.run_id, node)
    else if (here && run.starter === 'local' && (run.source === 'gui' || run.source === 'cli')) add(run.run_id, null)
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
