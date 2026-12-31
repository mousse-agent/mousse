import { useEffect } from 'react'
import { create } from 'zustand'
import type { SpeechConnection } from '../../shared/speechProviders'
import { readableError } from '../lib/errorText'
import { onProviderListingsChanged } from '../lib/providerSnapshots'
import { providersApi } from '../lib/providersComputer'
import { errorCodeOf } from '../lib/threadSetup'
import { readComputerAgain } from '../speechModels/modelStates'
import { useAppStore } from '../stores/appStore'

/** The speech providers of a computer, as last read. A key is only ever sent to that computer, never read back or kept here. */
export interface SpeechConnectionsRead {
  /** Absent until read, and while `problem` says why they cannot be. */
  connections?: readonly SpeechConnection[]
  version?: string
  /** `outdated`: a Mousse there from before its speech providers could be changed from here. `refused`: it does not allow it. */
  problem?: 'outdated' | 'refused' | 'failed'
  /** The provider connected just now: its row says so for a moment. */
  fresh?: string
}

const useReads = create<Record<string, SpeechConnectionsRead>>(() => ({}))
const keyOf = (profileId: string, node: string | undefined): string => `${profileId}|${node ?? ''}`
const patch = (key: string, change: SpeechConnectionsRead): void => useReads.setState((reads) => ({ [key]: { ...reads[key], ...change } }))

/** Only the newest read of a computer counts: an older, slower one never brings back what was changed since. */
const latest = new Map<string, number>()
let reads = 0

async function readSpeechConnections(node?: string): Promise<void> {
  const key = keyOf(useAppStore.getState().profileId, node)
  const read = ++reads
  latest.set(key, read)
  try {
    const { connections, version } = await providersApi(node).speech.connections()
    if (latest.get(key) !== read) return
    const before = useReads.getState()[key]?.version
    patch(key, { connections, version, problem: undefined })
    // Its models come with its speech options, which are read once: again when they changed.
    if (node && before !== undefined && before !== version) readComputerAgain(node)
  } catch (error) {
    if (latest.get(key) !== read) return
    const code = errorCodeOf(error)
    const problem = code === 'computer_outdated' ? 'outdated' : code === 'computer_forbidden' ? 'refused' : 'failed'
    // One read that failed on the way takes nothing from the page; a refusal does.
    patch(key, problem === 'failed' && useReads.getState()[key]?.connections ? {} : { connections: undefined, version: undefined, problem })
  }
}

/** Another computer sends no word of its changes: its providers are looked at this often while its page is open. */
const WATCH_MS = 5_000
const NOTHING: SpeechConnectionsRead = {}

/** The speech providers of this computer, or of `node`, kept current while shown. */
export function useSpeechConnections(node?: string): SpeechConnectionsRead {
  const profileId = useAppStore((state) => state.profileId)
  useEffect(() => {
    if (!node) {
      void readSpeechConnections()
      return onProviderListingsChanged(() => void readSpeechConnections())
    }
    let timer = 0
    let shown = true
    // The next look waits for this answer, however slow the way there is.
    const look = (): void => void readSpeechConnections(node).then(() => { if (shown) timer = window.setTimeout(look, WATCH_MS) })
    look()
    return () => {
      shown = false
      window.clearTimeout(timer)
    }
  }, [node, profileId])
  return useReads((state) => state[keyOf(profileId, node)]) ?? NOTHING
}

/** How long a row says "Connected" after its provider was connected. */
const FRESH_MS = 2_500

/**
 * Connects a provider on this computer or on `node`, with `replace` changes its key, and with `null` disconnects it. The
 * key goes there in this one call. Rejects with the reason.
 */
export async function saveSpeechKey(node: string | undefined, providerId: string, apiKey: string | null, replace: boolean): Promise<void> {
  const key = keyOf(useAppStore.getState().profileId, node)
  await providersApi(node).speech.setKey(providerId, apiKey, replace)
  await readSpeechConnections(node)
  if (node) readComputerAgain(node)
  if (apiKey === null || replace) return
  patch(key, { fresh: providerId })
  setTimeout(() => { if (useReads.getState()[key]?.fresh === providerId) patch(key, { fresh: undefined }) }, FRESH_MS)
}

/** Why a change of a speech provider was not saved, in one line; `name` is the other computer it was for. */
export function speechKeyProblem(error: unknown, name: string | undefined): string {
  const code = errorCodeOf(error)
  if (name && code === 'computer_forbidden') return refusedText(name)
  return readableError(error, 'Could not save the key. Try again.')
}

export const refusedText = (name: string): string => `${name} doesn't let this computer change its speech providers. Allow it there in Settings, Devices.`
