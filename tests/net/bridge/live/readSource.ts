/** What a source of a live view gives one device: its whole state, and what it said changed since it is watched. */
import { ForReader, type LiveSource } from '../../../../src/mms/bridge/live/LiveView'
import { ListsSource, type ListsServices } from '../../../../src/mms/bridge/live/lists'
import type { LiveChange } from '../../../../src/shared/bridge/live'
import type { ListsState } from '../../../../src/shared/bridge/liveLists'
import type { NodeId } from '../../../../src/shared/net'

export function watchSource(source: LiveSource, reader = 'reader') {
  const changes: LiveChange[] = []
  const say = (type: string, data: unknown): void =>
    void changes.push({ type, data: data instanceof ForReader ? data.of(reader as NodeId) : data })
  const stop = source.watch({
    change: (_key, type, data) => say(type, data),
    notice: (_key, type, data) => say(type, data),
    restart: () => say('restart', undefined),
    fail: (error) => {
      throw error
    }
  })
  // What it says as it starts is in the state every reader gets first.
  changes.length = 0
  return { full: () => source.full(reader as NodeId), changes, stop }
}

export function readSource(source: LiveSource, reader?: string): unknown {
  const watched = watchSource(source, reader)
  try {
    return watched.full()
  } finally {
    watched.stop()
  }
}

/** The lists of `services` as the device `reader` gets them now. */
export const readLists = (services: unknown, reader?: string): ListsState =>
  readSource(new ListsSource(services as ListsServices), reader) as ListsState
