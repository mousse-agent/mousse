import { useEffect, useState } from 'react'
import type { MousseSettings } from '../../shared/settings'
import { readOwnerAddress, type OwnerAddressRecord, type OwnerAddressSurface } from '../../shared/ownerAddress'

type Listener = (record: OwnerAddressRecord | null) => void
/** The mounted readers: a save's answer reaches them at once, before the settings event does. */
const listeners = new Set<Listener>()

const recordOf = (settings: MousseSettings | null | undefined): OwnerAddressRecord | null => readOwnerAddress(settings?.profile?.ownerAddress) ?? null

/**
 * What bots call the owner (docs/plans/what-bots-call-you.md), as this profile's settings hold it, kept current with
 * every window's changes. `undefined` while it is read; `null` from a service that has no such record (an older one),
 * where the fields stay hidden.
 */
export function useOwnerAddress(): OwnerAddressRecord | null | undefined {
  const [record, setRecord] = useState<OwnerAddressRecord | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    const set: Listener = (next) => { if (live) setRecord(next) }
    listeners.add(set)
    // A window without the settings bridge (a test page, a remote surface) has no field.
    const api = window.mousse?.settings as Partial<typeof window.mousse.settings> | undefined
    if (api?.get) void api.get().then((settings) => set(recordOf(settings)), () => set(null))
    else set(null)
    const off = api?.onChanged?.((settings) => set(recordOf(settings)))
    return () => { live = false; listeners.delete(set); off?.() }
  }, [])
  return record
}

async function send(method: 'ownerAddress.set' | 'ownerAddress.shown', params: Record<string, unknown>): Promise<void> {
  const answer = await window.mousse.platformRequest.request<{ settings?: MousseSettings }>(method, params)
  if (answer?.settings) for (const listener of listeners) listener(recordOf(answer.settings))
}

/** Saves the name every bot uses; null or blank clears it. Rejects with why when it is not saved. */
export async function saveOwnerName(name: string | null): Promise<void> {
  await send('ownerAddress.set', { name: name?.trim() ? name.trim() : null })
}

/** A setup surface showed its field: it does not show it again for this profile. Best effort. */
export function markOwnerNameShown(surface: OwnerAddressSurface): void {
  void send('ownerAddress.shown', { surface }).catch(() => undefined)
}

/** One plain line for a save that failed. */
export function ownerNameFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return /^Not saved:/.test(message) ? message : "Couldn't save the name. Try again."
}
