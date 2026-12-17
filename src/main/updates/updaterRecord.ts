import { readFileSync } from 'node:fs'
import { atomicWriteJsonSync } from '../../mms/data/AtomicFs'
import type { UpdateChannel } from '../../shared/updates'

/** What the updater keeps between launches, in Electron's userData directory. */
export interface UpdaterRecord {
  /** Set only when the user picked a channel; otherwise the build's own channel applies. */
  channel?: UpdateChannel
  /** A stable version installed while following nightlies: that build keeps following nightlies. */
  stableFromNightly?: string
  /**
   * Written just before the installer runs, so the next launch can tell whether it applied. `fromNightly` marks a
   * stable build installed from the nightly channel; it becomes `stableFromNightly` once that build runs.
   */
  install?: { from: string; to: string; at: number; fromNightly?: true }
}

export interface UpdaterRecordStore {
  read(): UpdaterRecord
  write(record: UpdaterRecord): void
}

function isChannel(value: unknown): value is UpdateChannel {
  return value === 'stable' || value === 'nightly'
}

/** A small JSON file, replaced atomically. A missing or unreadable file reads as empty. */
export function updaterRecordFile(path: string): UpdaterRecordStore {
  return {
    read() {
      try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
        const install = raw.install as UpdaterRecord['install'] | undefined
        return {
          ...(isChannel(raw.channel) ? { channel: raw.channel } : {}),
          ...(typeof raw.stableFromNightly === 'string' ? { stableFromNightly: raw.stableFromNightly } : {}),
          ...(install && typeof install.from === 'string' && typeof install.to === 'string' && typeof install.at === 'number'
            ? { install: { from: install.from, to: install.to, at: install.at, ...(install.fromNightly === true ? { fromNightly: true as const } : {}) } }
            : {})
        }
      } catch {
        return {}
      }
    },
    write(record) {
      // Retries the rename while Windows briefly holds the file, and removes the temp file on failure.
      atomicWriteJsonSync(path, record)
    }
  }
}
