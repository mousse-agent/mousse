import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ipcMain } from 'electron'
import { atomicWriteJsonSync } from '../../mms/data/AtomicFs'
import { logError } from '../../mms/log/diag'
import { decideWhatsNew, WHATS_NEW_IPC, type WhatsNewState } from '../../shared/changelog'
import { updaterRecordFile } from '../updates/updaterRecord'

/** `whats-new.json` in Electron's userData folder: the version whose changes were last seen. */
export interface WhatsNewRecord {
  seen?: string
}

export interface WhatsNewStore {
  read(): WhatsNewRecord
  write(record: WhatsNewRecord): void
}

/** A small JSON file, replaced atomically: a full disk leaves the old file whole. Unreadable reads as empty. */
export function whatsNewFile(path: string): WhatsNewStore {
  return {
    read() {
      try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
        return typeof raw.seen === 'string' ? { seen: raw.seen } : {}
      } catch {
        return {}
      }
    },
    write(record) {
      atomicWriteJsonSync(path, record)
    }
  }
}

/**
 * Decides once per launch whether "What's new" shows, and remembers the version when it is closed. A failed write is
 * logged and never stops Mousse: the old record stays, so the changes show again next launch.
 */
export class WhatsNew {
  private pending: WhatsNewState | null

  constructor(private readonly options: { store: WhatsNewStore; current: string; installedFrom?: string }) {
    const decision = decideWhatsNew({ ...options.store.read(), installedFrom: options.installedFrom, current: options.current })
    this.pending = decision.show ?? null
    if (decision.remember) this.save(decision.remember)
  }

  get(): WhatsNewState | null {
    return this.pending
  }

  dismiss(): void {
    if (!this.pending) return
    this.pending = null
    this.save(this.options.current)
  }

  private save(seen: string): void {
    try {
      this.options.store.write({ seen })
    } catch (error) {
      logError('whats-new', 'Could not save the last seen version', error)
    }
  }
}

/**
 * Starts "What's new". Call before the updater starts: it reads the version an in-app update replaced from
 * `updates.json`, which the updater clears on start. Only for a packaged build: a development build reports
 * package.json's version and may share the installed app's user data, so it must not record a version the installed
 * app then reads as newer (MOUSSE_WHATS_NEW_IN_DEV=1 passes `packaged` to check it). Null when off; the window then
 * finds no handler and shows nothing.
 */
export function startWhatsNew(options: { userData: string; current: string; packaged: boolean }): WhatsNew | null {
  if (!options.packaged) return null
  const install = updaterRecordFile(join(options.userData, 'updates.json')).read().install
  const whatsNew = new WhatsNew({
    store: whatsNewFile(join(options.userData, 'whats-new.json')),
    current: options.current,
    // Only an install that reached this version counts; a failed one leaves `from` running.
    ...(install && install.to === options.current ? { installedFrom: install.from } : {})
  })
  ipcMain.removeHandler(WHATS_NEW_IPC.get)
  ipcMain.removeHandler(WHATS_NEW_IPC.dismiss)
  ipcMain.handle(WHATS_NEW_IPC.get, () => whatsNew.get())
  ipcMain.handle(WHATS_NEW_IPC.dismiss, () => whatsNew.dismiss())
  return whatsNew
}
