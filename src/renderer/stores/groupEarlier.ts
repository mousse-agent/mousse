import { createStore } from 'zustand/vanilla'
import type { GroupView } from './groupsStore'

type Reading = { view: GroupView; state: 'loading' | 'failed' }

/**
 * Reads the messages before the ones a window shows, a page each time the reader asks, up to the first one this member
 * may read. Nothing is asked by itself: a page that failed waits for Retry. One request at a time per channel.
 */
export function createGroupEarlier(port: {
  key(view: GroupView): string
  /** Where what is shown begins, once its server answered this view and as long as there are messages before that. */
  oldest(view: GroupView): string | undefined
  current(view: GroupView): boolean
  /** Changes when access to the channel is lost, also when it is given back. */
  holds(view: GroupView): string
  /** Shows the page before that number. */
  read(view: GroupView, before: string, since: string): Promise<unknown>
  /** The server refused this channel. */
  refused(view: GroupView): void
}) {
  const store = createStore<{ channels: ReadonlyMap<string, Reading> }>(() => ({ channels: new Map() }))
  function set(id: string, reading?: Reading) {
    const channels = new Map(store.getState().channels)
    if (reading) channels.set(id, reading)
    else channels.delete(id)
    store.setState({ channels })
  }
  return {
    store,
    /** Whether there are older messages to ask for. */
    more: (view: GroupView) => port.oldest(view) !== undefined,
    /** `again`: the person pressed Retry. */
    async load(view: GroupView, again = false): Promise<void> {
      const id = port.key(view)
      const last = store.getState().channels.get(id)
      const before = port.oldest(view)
      if (last?.state === 'loading' || (last?.view === view && !again) || before === undefined) return
      const since = port.holds(view)
      let failed = false
      set(id, { view, state: 'loading' })
      try {
        await port.read(view, before, since)
      } catch (error) {
        // The answer to a view that is gone, or to access that was lost, says nothing about what is shown now.
        if (!port.current(view) || since !== port.holds(view)) return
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
