import type { GroupInfo, GroupNotLive, GroupWatchEvent, GroupWatchReply } from '../../shared/groups'
import { readRetry, type ReadRetry } from './groupReads'

const RETRY_FIRST_MS = 2_000
const RETRY_LONGEST_MS = 5 * 60_000

/** The channels of a running watch after the Group changed: it took up the added ones by itself. */
export function afterRevision(channelIds: ReadonlySet<string>, event: Extract<GroupWatchEvent, { reason: 'revision' }>): ReadonlySet<string> {
  if (!event.channelsAdded && !event.channelsRemoved) return channelIds
  const now = new Set([...channelIds, ...(event.channelsAdded ?? [])])
  for (const id of event.channelsRemoved ?? []) now.delete(id)
  return now
}

/**
 * Live updates of the Groups this window lists but does not show, for their unread counts. A Group is read once after its
 * watch starts and once for each word about it. A channel that read shows and its watch was not asked for is asked for
 * once. A lost connection and a failed read are tried again after growing waits, a refused one of either at `wake`.
 * While all is well nothing is on a timer. One request goes out at a time, and none while `held()`: the shown Group comes first.
 */
export function otherGroups(deps: {
  watch: (groupId: string, channelIds: string[]) => Promise<Partial<GroupWatchReply> | null>
  /** What the server can't keep live, as the watch that counts now was answered. */
  note: (groupId: string, notLive?: GroupNotLive) => void
  unwatch: (groupId: string) => void
  read: (groupId: string) => Promise<GroupInfo>
  show: (info: GroupInfo) => void
  held: () => boolean
}) {
  // `lost` waits for the timer, `refused` for a word.
  // `channelIds`: those asked for, and those the running watch took up or let go of since.
  // `reread`: its channels were read again because this list of them was refused.
  const watches = new Map<string, { channelIds: ReadonlySet<string>; state: 'due' | 'on' | 'lost' | 'refused'; reread?: boolean }>()
  const unread = new Set<string>()
  // Reads that failed, until one works.
  const owed = new Map<string, ReadRetry>()
  // The Groups listed now, the shown one too: a failed read of another is not wanted any more.
  let listed: ReadonlySet<string> = new Set()
  // The read on its way. `void`: access to the Group ended since it was asked for. `woken`: `wake` came since.
  let reading: { groupId: string; void?: true; woken?: true } | undefined
  let era = 0
  let working = false
  let more = false
  let attempt = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  function lost(code: unknown): 'lost' | 'refused' {
    if (code === 'access_denied' || code === 'trust_failed' || code === 'limit' || code === 'unsupported' || String(code).startsWith('pass_')) return 'refused'
    timer ??= setTimeout(() => {
      timer = undefined
      retry('lost')
    }, Math.min(RETRY_FIRST_MS * 2 ** attempt++, RETRY_LONGEST_MS))
    return 'lost'
  }
  function retry(...states: string[]) {
    for (const watch of watches.values()) if (states.includes(watch.state)) watch.state = 'due'
    void work()
  }
  function drop(groupId: string) {
    owed.get(groupId)?.stop()
    owed.delete(groupId)
  }
  /** Reads the Group, or lets its failed read go on as soon as the server allows it. */
  function want(groupId: string) {
    const retry = owed.get(groupId)
    if (retry && reading?.groupId !== groupId) retry.word()
    else unread.add(groupId)
  }
  async function step(): Promise<boolean> {
    const started = era
    const [groupId] = unread
    if (groupId !== undefined) {
      unread.delete(groupId)
      owed.get(groupId)?.stop()
      const mine: typeof reading = (reading = { groupId })
      let failure: unknown
      const info = await deps.read(groupId).catch((error: unknown) => void (failure = error))
      if (reading === mine) reading = undefined
      if (started !== era || mine.void) return true
      if (info) {
        drop(groupId)
        // Something was said meanwhile: the next read has it.
        if (!unread.has(groupId)) deps.show(info)
      } else if (listed.has(groupId)) {
        const retry =
          owed.get(groupId) ??
          readRetry(() => {
            unread.add(groupId)
            void work()
          })
        owed.set(groupId, retry)
        retry.failed(failure, unread.delete(groupId) || mine.woken)
      }
      return true
    }
    const due = [...watches].find(([, w]) => w.state === 'due')
    if (!due) return false
    const [id, watch] = due
    // An end can arrive before this answer is handled here.
    watch.state = 'on'
    try {
      const reply = await deps.watch(id, [...watch.channelIds])
      if (started !== era || watches.get(id) !== watch || watch.state !== 'on') return true
      deps.note(id, reply?.notLive)
      attempt = 0
      want(id)
    } catch (error) {
      if (started !== era || watches.get(id) !== watch) return true
      const code = (error as { code?: unknown } | null)?.code
      watch.state = lost(code)
      // Its channels may be others now: read once, and `follow` watches those.
      if ((code === 'access_denied' || code === 'stale_revision') && !watch.reread) {
        watch.reread = true
        want(id)
      }
    }
    return true
  }
  async function work() {
    // It may just have found nothing to do: it looks once more.
    more = true
    if (working) return
    working = true
    try {
      while (more && !deps.held()) {
        more = false
        while (!deps.held() && (await step()));
      }
    } finally {
      working = false
    }
  }
  return {
    /** Watches exactly these. `shown` is watched by the window itself, so it is only let go of here. */
    follow(groups: readonly { groupId: string; channelIds: string[] }[], shown: string | null) {
      const now = (listed = new Set(groups.map((g) => g.groupId)))
      for (const id of [...watches.keys()]) {
        if (id === shown) watches.delete(id)
        else if (!now.has(id)) {
          watches.delete(id)
          deps.unwatch(id)
        }
      }
      for (const id of [...owed.keys()]) if (!now.has(id)) drop(id)
      for (const { groupId, channelIds } of groups)
        if (groupId !== shown && channelIds.length) {
          const watch = watches.get(groupId)
          // A running watch hears of channels added since it started, but not of one added while there was none.
          const changed = watch && (channelIds.some((id) => !watch.channelIds.has(id)) || (watch.state !== 'on' && watch.channelIds.size !== channelIds.length))
          if (!watch || changed) watches.set(groupId, { channelIds: new Set(channelIds), state: 'due' })
        }
      void work()
    },
    /** The window no longer shows this Group; its watch, which was asked for these channels, goes on here. */
    adopt(groupId: string, channelIds: Iterable<string>) {
      watches.set(groupId, { channelIds: new Set(channelIds), state: 'on' })
    },
    changed(event: GroupWatchEvent) {
      const watch = watches.get(event.groupId)
      if (!watch) return
      if (event.reason === 'ended') {
        if (event.error === 'access_denied' || event.error === 'trust_failed') this.refused(event.groupId)
        watch.state = event.error === 'unwatched' ? 'refused' : lost(event.error)
      } else {
        if (event.reason === 'revision') watch.channelIds = afterRevision(watch.channelIds, event)
        this.read(event.groupId)
      }
    },
    /** The Group's counts may have changed. */
    read(groupId: string) {
      want(groupId)
      void work()
    },
    /** Access to the Group ended: what was asked of it before is not shown any more. */
    refused(groupId: string) {
      unread.delete(groupId)
      drop(groupId)
      if (reading?.groupId === groupId) reading.void = true
    },
    /** Something changed that can lift a refusal or let a failed read work, or the person is back. */
    wake() {
      if (reading) reading.woken = true
      for (const [groupId, failed] of owed) if (groupId !== reading?.groupId) failed.word()
      retry('refused', 'lost')
    },
    /** Everything asked before counts for nothing. */
    reset(tell = false) {
      era++
      clearTimeout(timer)
      timer = undefined
      attempt = 0
      if (tell) for (const id of watches.keys()) deps.unwatch(id)
      watches.clear()
      unread.clear()
      for (const id of [...owed.keys()]) drop(id)
    }
  }
}
