import { createStore } from 'zustand/vanilla'
import type { GroupView } from './groupsStore'

type Reading = { view: GroupView; state: 'loading' | 'failed' }

/**
 * Reads the messages before the ones a window shows, a page each time the reader asks, up to the first one this member
 * may read. Nothing is asked by itself: a page that failed waits for Retry. One request at a time per list: a channel's
 * own (`list` is empty), or the replies to one of its messages.
 */
export function createGroupEarlier(port: {
  key(view: GroupView): string
  /** Where what is shown begins, once its server answered this view and as long as there are messages before that. */
  oldest(view: GroupView, list: string): string | undefined
  current(view: GroupView): boolean
  /** Changes when access to the channel is lost, also when it is given back. */
  holds(view: GroupView): string
  /** Shows the page before that number. */
  read(view: GroupView, list: string, before: string, since: string): Promise<unknown>
  /** The server refused this channel. */
  refused(view: GroupView): void
}) {
  const store = createStore<{ lists: ReadonlyMap<string, Reading> }>(() => ({ lists: new Map() }))
  const key = (view: GroupView, list: string) => (list ? JSON.stringify([...(JSON.parse(port.key(view)) as string[]), list]) : port.key(view))
  function set(id: string, reading?: Reading) {
    const lists = new Map(store.getState().lists)
    if (reading) lists.set(id, reading)
    else lists.delete(id)
    store.setState({ lists })
  }
  return {
    store,
    /** Whether there are older messages to ask for. */
    more: (view: GroupView, list = '') => port.oldest(view, list) !== undefined,
    /** One that failed before the channel was opened again says nothing now. */
    state(view: GroupView, list = '') {
      const reading = store.getState().lists.get(key(view, list))
      return reading && (reading.state === 'loading' || reading.view === view) ? reading.state : 'idle'
    },
    /** `again`: the person pressed Retry. */
    async load(view: GroupView, list = '', again = false): Promise<void> {
      const id = key(view, list)
      const last = store.getState().lists.get(id)
      const before = port.oldest(view, list)
      if (last?.state === 'loading' || (last?.view === view && !again) || before === undefined) return
      const since = port.holds(view)
      let failed = false
      set(id, { view, state: 'loading' })
      try {
        await port.read(view, list, before, since)
      } catch (error) {
        // The answer to a view that is gone, or to access that was lost, says nothing about what is shown now.
        if (!port.current(view) || since !== port.holds(view)) return
        if ((error as { code?: unknown } | null)?.code === 'access_denied') return port.refused(view)
        failed = true
      } finally {
        set(id, failed ? { view, state: 'failed' } : undefined)
      }
    },
    /** Reads on until this one is `there`, or there are none before it. */
    async upTo(view: GroupView, list: string, there: () => boolean): Promise<void> {
      let last: string | undefined
      for (let from = port.oldest(view, list); from !== undefined && from !== last && !there(); from = port.oldest(view, list)) {
        last = from
        await this.load(view, list, true)
      }
    },
    /** Access was lost: what failed before says nothing about it any more. One on its way still ends by itself. */
    forget(about: (id: string) => boolean) {
      const { lists } = store.getState()
      const left = [...lists].filter(([id, { state }]) => state === 'loading' || !about(id))
      if (left.length < lists.size) store.setState({ lists: new Map(left) })
    }
  }
}
