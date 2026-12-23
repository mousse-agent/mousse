/** A live view as another device reads it over its connection: everything it was sent, and what ended it. */
import type { LiveBatch, LiveChange, LiveSubject } from '../../src/shared/bridge/live'
import type { NetError } from '../../src/shared/net'
import type { EngineClient } from '../../src/mms/netEngine/session/client'

export interface WatchedView {
  /** The whole state it was sent first (or last, when it was sent again). */
  full?: any
  changes: LiveChange[]
  /** The last batch it was sent: a whole state sent again is newer than every change before it. */
  last?: LiveBatch
  notices: LiveChange[]
  error?: NetError
  close(): void
}

export function watchView(client: Pick<EngineClient, 'view'>, subject: LiveSubject): WatchedView {
  const seen: WatchedView = { changes: [], notices: [], close: () => view.close() }
  const view = client.view(subject, {
    after: () => undefined,
    batch: (batch: LiveBatch) => {
      seen.last = batch
      if ('full' in batch) seen.full = batch.full
      else seen.changes.push(...batch.changes)
    },
    notice: (change: LiveChange) => void seen.notices.push(change),
    ended: (error: NetError) => void (seen.error = error)
  })
  return seen
}

/** The whole state of `subject` as the device on `client` may read it now; its refusal is thrown. */
export function readView(client: Pick<EngineClient, 'view'>, subject: LiveSubject): Promise<any> {
  return new Promise((resolve, reject) => {
    const view = client.view(subject, {
      after: () => undefined,
      batch: (batch: LiveBatch) => {
        view.close()
        resolve('full' in batch ? batch.full : undefined)
      },
      notice: () => undefined,
      ended: reject
    })
  })
}
