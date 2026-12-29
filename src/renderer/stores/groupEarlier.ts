import { createStore } from 'zustand/vanilla'
import { joinGroupHistory, type GroupHistory } from '../../shared/groupHistory'
import type { GroupPage } from '../../shared/groups'
import type { GroupView } from './groupsStore'

/** `stop`: nothing at or below this sequence is asked for: its time is over, or the server has nothing there. */
type Shown = GroupHistory & { stop?: string }
type Reading = { view: GroupView; state: 'loading' | 'failed' }

const later = (a = '0', b = '0') => (BigInt(a) > BigInt(b) ? a : b)

/** The page before what is shown, joined to it. The page is the newer answer, so its `floor` counts for both. */
function joined(page: GroupPage, shown: Shown): GroupHistory | null {
  const floor = later(page.floor, shown.floor)
  const after = (from: string) => (m: { sequence: string }) => BigInt(m.sequence) > BigInt(from)
  return joinGroupHistory(
    { ...page, messages: page.messages.filter(after(later(floor, shown.stop))) },
    { head: shown.head, floor, messages: shown.messages.filter(after(floor)) }
  )
}

/**
 * Reads the messages before the ones a window shows, a page each time the reader asks, up to the first one this member
 * may read. Nothing is asked by itself: a page that failed waits for Retry. One request at a time per channel.
 */
export function createGroupEarlier(port: {
  key(view: GroupView): string
  offered(): boolean
  shown(view: GroupView): Shown | undefined
  /** The view is on screen, and its server answered what is shown. */
  answered(view: GroupView): boolean
  /** Changes when access to the channel is lost, also when it is given back. */
  holds(view: GroupView): string
  read(view: GroupView, before: string, since: string): Promise<GroupPage>
  show(view: GroupView, history: GroupHistory, stop?: string): void
  /** The server refused this channel. */
  refused(view: GroupView): void
  /** What is shown is not the server's history any more: it is read again. */
  outdated(): void
}) {
  const store = createStore<{ channels: ReadonlyMap<string, Reading> }>(() => ({ channels: new Map() }))
  function set(id: string, reading?: Reading) {
    const channels = new Map(store.getState().channels)
    if (reading) channels.set(id, reading)
    else channels.delete(id)
    store.setState({ channels })
  }
  /** Whether there are older messages to ask for. */
  function more(view: GroupView): boolean {
    if (!port.offered() || !port.answered(view)) return false
    const shown = port.shown(view)
    const first = shown?.messages[0]
    return !!first && BigInt(first.sequence) > BigInt(later(shown.floor, shown.stop)) + 1n
  }
  return {
    store,
    more,
    /** `again`: the person pressed Retry. */
    async load(view: GroupView, again = false): Promise<void> {
      const id = port.key(view)
      const last = store.getState().channels.get(id)
      if (last?.state === 'loading' || (last?.view === view && !again) || !more(view)) return
      const asked = port.shown(view)!
      const first = asked.messages[0]
      const since = port.holds(view)
      let failed = false
      set(id, { view, state: 'loading' })
      try {
        const page = await port.read(view, first.sequence, since)
        const now = port.shown(view)
        // Meanwhile the channel started over, or its oldest messages went: this page belongs before others.
        if (now?.messages[0]?.messageId !== first.messageId) return
        // Restored from a backup since.
        if (BigInt(page.head) < BigInt(asked.head)) return port.outdated()
        const history = joined(page, now)
        if (!history) throw new Error('This page does not end where the messages shown begin')
        port.show(view, history, page.messages.length ? undefined : String(BigInt(first.sequence) - 1n))
      } catch (error) {
        // The answer to a view that is gone, or to access that was lost, says nothing about what is shown now.
        if (!port.answered(view) || since !== port.holds(view)) return
        if ((error as { code?: unknown } | null)?.code === 'access_denied') return port.refused(view)
        failed = true
      } finally {
        set(id, failed ? { view, state: 'failed' } : undefined)
      }
    },
    /** Access was lost: what failed before says nothing about it any more. One on its way still ends by itself. */
    forget(about: (id: string) => boolean) {
      const { channels } = store.getState()
      const left = [...channels].filter(([id, { state }]) => state === 'loading' || !about(id))
      if (left.length < channels.size) store.setState({ channels: new Map(left) })
    }
  }
}
