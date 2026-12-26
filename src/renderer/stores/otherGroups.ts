import type { GroupInfo, GroupNotLive, GroupWatchEvent, GroupWatchReply } from '../../shared/groups'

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
 * watch starts and once for each word about it, never on a timer. A channel that read shows and its watch was not asked
 * for is asked for once. A lost connection is tried again after growing waits;
 * a refused watch and a failed read wait for `wake`. One request goes out at a time, and none while `held()`: the shown Group comes first.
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
  // Reads that failed: done at the next word about the Group, or at `wake`.
  const owed = new Set<string>()
  // The read on its way. `void`: access to the Group ended since it was asked for.
  let reading: { groupId: string; void?: true } | undefined
  let era = 0
  let working = false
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
  async function step(): Promise<boolean> {
    const started = era
    const [groupId] = unread
    if (groupId !== undefined) {
      unread.delete(groupId)
      owed.delete(groupId)
      const mine: typeof reading = (reading = { groupId })
      const info = await deps.read(groupId).catch(() => undefined)
      if (reading === mine) reading = undefined
      if (started !== era || mine.void) return true
      if (!info) owed.add(groupId)
      // Something was said meanwhile: the next read has it.
      else if (!unread.has(groupId)) deps.show(info)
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
      unread.add(id)
    } catch (error) {
      if (started !== era || watches.get(id) !== watch) return true
      const code = (error as { code?: unknown } | null)?.code
      watch.state = lost(code)
      // Its channels may be others now: read once, and `follow` watches those.
      if ((code === 'access_denied' || code === 'stale_revision') && !watch.reread) {
        watch.reread = true
        unread.add(id)
      }
    }
    return true
  }
  async function work() {
    if (working) return
    working = true
    try {
      while (!deps.held() && (await step()));
    } finally {
      working = false
    }
  }
  return {
    /** Watches exactly these. `shown` is watched by the window itself, so it is only let go of here. */
    follow(groups: readonly { groupId: string; channelIds: string[] }[], shown: string | null) {
      const listed = new Set(groups.map((g) => g.groupId))
      for (const id of [...watches.keys()]) {
        if (id === shown) watches.delete(id)
        else if (!listed.has(id)) {
          watches.delete(id)
          owed.delete(id)
          deps.unwatch(id)
        }
      }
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
      unread.add(groupId)
      void work()
    },
    /** Access to the Group ended: what was asked of it before is not shown any more. */
    refused(groupId: string) {
      unread.delete(groupId)
      owed.delete(groupId)
      if (reading?.groupId === groupId) reading.void = true
    },
    /** Something changed that can lift a refusal or let a failed read work, or the person is back. */
    wake() {
      for (const groupId of owed) unread.add(groupId)
      owed.clear()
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
      owed.clear()
    }
  }
}
