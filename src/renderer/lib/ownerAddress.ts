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

async function send<T extends { settings?: MousseSettings }>(method: 'ownerAddress.set' | 'ownerAddress.shown', params: Record<string, unknown>): Promise<T> {
  const answer = await window.mousse.platformRequest.request<T>(method, params)
  if (answer?.settings) for (const listener of listeners) listener(recordOf(answer.settings))
  return answer
}

/** Saves the name every bot uses (Settings); null or blank clears it. Rejects when it is not saved. */
export async function saveOwnerName(name: string | null): Promise<void> {
  await send('ownerAddress.set', { name: name?.trim() ? name.trim() : null })
}

/**
 * Saves a name typed in a setup field (Set up Mousse, New bot), only while no name is set, or while it is still
 * `replaces` (the name this field saved before): one saved elsewhere since, in Settings or from a bot's chat, stays.
 * Whether it was saved; rejects when it can't be.
 */
export async function saveSetupOwnerName(name: string, replaces?: string): Promise<boolean> {
  const answer = await send<{ saved?: boolean; settings?: MousseSettings }>('ownerAddress.set', { name: name.trim(), setup: true, ...(replaces ? { replaces } : {}) })
  return answer?.saved !== false
}

/**
 * This window's claims for the profile it shows, asked once each: a remount (or React's second effect) gets the same
 * answer, and another profile in the same window asks its own.
 */
const claims = new Map<string, Promise<boolean>>()

/**
 * Claims a setup surface's field for this window on `profileId`, asked only while it is `due` (`ownerNameFieldDue`):
 * true only for the one window the service gives it to; that window shows it each time the surface opens. A failed ask
 * is no claim.
 */
export function claimOwnerNameField(profileId: string, surface: OwnerAddressSurface, due: boolean): Promise<boolean> {
  const key = `${profileId}\n${surface}`
  const held = claims.get(key)
  if (held) return held
  if (!due) return Promise.resolve(false)
  const claim = send<{ claimed?: boolean; settings?: MousseSettings }>('ownerAddress.shown', { surface }).then((answer) => answer?.claimed === true, () => false)
  claims.set(key, claim)
  return claim
}

/** A window that starts again holds no claims (tests stand for a new window with it). */
export function forgetOwnerNameClaims(): void {
  claims.clear()
}

/** Why a name was refused, in a few plain words; undefined when it could not be written (or anything else failed). */
export function ownerNameRefusal(error: unknown): string | undefined {
  const shape = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : undefined
  return shape?.code === 'invalid_params' && typeof shape.message === 'string' && shape.message ? shape.message : undefined
}
