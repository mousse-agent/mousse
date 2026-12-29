import type { GroupPage } from './groups'

/** A contiguous run of a channel's messages. Messages never change once sent; only retention (`floor`) removes them. */
export type GroupHistory = Pick<GroupPage, 'head' | 'floor' | 'messages'>

/** The newest messages of a channel that MMS keeps for its next open, in memory and on disk. A window shows as many as were read. */
export const GROUP_CACHED_MESSAGES = 240

const last = (history: GroupHistory) => history.messages.at(-1)?.sequence

/**
 * Joins an older run to a newer one, without duplicates. The newer run decides: its `floor` is what retention removed,
 * and anything of the older run at or below it, or past the newer head (a server restored from a backup), is left out. `null` when messages between them are
 * missing, or when the two disagree about a message, so the caller never shows a hidden gap or another history.
 */
export function joinGroupHistory(older: GroupHistory, newer: GroupHistory): GroupHistory | null {
  const head = BigInt(newer.head)
  const floor = BigInt(newer.floor ?? '0')
  const kept = older.messages.filter((m) => BigInt(m.sequence) > floor && BigInt(m.sequence) <= head)
  const added = newer.messages
  const start = added[0] && BigInt(added[0].sequence)
  if (start !== undefined && kept.length) {
    if (BigInt(kept.at(-1)!.sequence) + 1n < start) return null
    if (BigInt(added.at(-1)!.sequence) + 1n < BigInt(kept[0].sequence)) return null
    const ids = new Map(added.map((m) => [m.sequence, m.messageId]))
    if (kept.some((m) => ids.has(m.sequence) && ids.get(m.sequence) !== m.messageId)) return null
  }
  const end = added.length ? BigInt(added.at(-1)!.sequence) : undefined
  const messages = [
    ...kept.filter((m) => start === undefined || BigInt(m.sequence) < start),
    ...added,
    ...kept.filter((m) => end !== undefined && BigInt(m.sequence) > end)
  ]
  return {
    head: last({ head: newer.head, messages }) ?? newer.head,
    ...(floor ? { floor: String(floor) } : {}),
    messages
  }
}
