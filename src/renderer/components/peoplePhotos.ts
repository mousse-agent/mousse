import { createContext } from 'react'
import { avatarAddress } from '../../shared/pullRequestText'

/** The host whose people are shown: a login is someone else on another one. */
export const PeopleHostContext = createContext('')

const keyOf = (host: string, login: string): string => `${host}/${login.replace(/\[bot\]$/, '')}`.toLowerCase()

/** The addresses the host gave with what was read, by who they are of. In memory only. */
const photos = new Map<string, string>()

export function rememberPhotos(host: string, found: Readonly<Record<string, string>> | undefined): void {
  for (const [login, address] of Object.entries(found ?? {})) photos.set(keyOf(host, login), address)
}

/** The address of a person's photo; null for one whose letter is shown. `known` is one read with what is drawn. */
export function photoOf(host: string, login: string, known?: string | null): string | null {
  const address = avatarAddress(known ?? photos.get(keyOf(host, login)))
  return address && !failed.has(address) ? address : null
}

/** What was loaded before shows at once, and what failed is not asked for again. */
const loaded = new Set<string>()
const failed = new Set<string>()

export const photoLoaded = (address: string): boolean => loaded.has(address)
export function photoEnded(address: string, how: 'loaded' | 'failed'): void {
  (how === 'loaded' ? loaded : failed).add(address)
}
