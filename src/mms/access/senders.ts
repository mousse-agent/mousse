import type { NodeId } from '../../shared/net'
import { ME } from '../../shared/accessByPerson'
import { cleanDeviceName } from '../../shared/bridge/deviceName'
import type { MessageSender, ThreadSenders } from '../../shared/people'
import { pairingsOf } from '../bridge/routed/deviceRuns'
import type { MmsProfileServices } from '../MmsProfileServices'

/** Read from at most this many records of a thread, the newest. */
const RECORDS_MAX = 5_000

/**
 * Who sent the messages of a thread here, for whoever asks: `caller`, another computer, or without it a window of this
 * one. The run log says it: a turn's `run.sent_from`, and a message that joined a running turn has `run.joined_from` with
 * its id. Only names are told, and to another computer never a nickname given here.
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
  const seen = new Set<string>()
  const add = (id: string, node: unknown): void => {
    if (seen.has(id)) return
    seen.add(id)
    if (typeof node === 'string' && !known.has(node as NodeId)) known.set(node as NodeId, senderOf(node as NodeId))
    const sender = typeof node === 'string' ? known.get(node as NodeId) : here
    if (sender) senders[id] = sender
  }
  const records = store
    .statement(
      `SELECT type, run_id AS run, json_extract(payload, '$.node') AS node, json_extract(payload, '$.message') AS message FROM
         (SELECT seq, type, run_id, payload FROM thread_events WHERE thread_id = ? AND type IN ('run.sent_from', 'run.joined_from') AND run_id IS NOT NULL ORDER BY seq DESC LIMIT ?)
       ORDER BY seq`
    )
    .all(threadId, RECORDS_MAX) as Array<{ type: string; run: string; node: string | null; message: string | null }>
  for (const { type, run, node, message } of records) {
    if (type === 'run.sent_from') add(run, node)
    else if (message) add(message, node)
  }
  if (here)
    for (const { run } of store
      .statement("SELECT run_id AS run FROM runs WHERE thread_id = ? AND starter = 'local' AND source IN ('gui', 'cli') ORDER BY rowid DESC LIMIT ?")
      .all(threadId, RECORDS_MAX) as Array<{ run: string }>)
      add(run, null)
  return { senders }
}
