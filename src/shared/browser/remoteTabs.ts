import { isId } from '../net/ids'
import { parseQualifiedId } from '../threadRef'
import { botBrowserPartition, botPartitionHomeThread, looksLikeBotPartition } from './botTabs'

/**
 * Browser tabs of a thread that runs on another computer. The page is drawn here, but its loopback addresses
 * (`localhost`, `127.0.0.1`, `[::1]`) are that computer's: they go through a proxy in a session of their own, one per
 * computer, so its cookies and proxy settings never mix with the tabs that browse from this computer.
 */

/** The browser partition of `profileId` (the same words as `profileBrowserPartition` in the main process). */
function profilePartition(profileId: string): string {
  const id = profileId.trim().toLowerCase()
  return id ? `persist:mousse-profile-${id}` : 'persist:mousse-browser'
}

const REMOTE_INFIX = '-on-'

/**
 * An incognito chat's own browser session (issue #3164): in memory only (no `persist:`), one per chat (or per new chat
 * with Incognito on, carried to the chat its send makes), so its cookies, storage and cache never reach another tab and
 * go with it. Its key is `<owner>.<nonce>`: the owner is the chat's id, or a new chat's draft key (`incognito-draft-…`),
 * and the nonce is new for each session, so a chat opened again (Undo) never browses in an old one.
 */
const INCOGNITO_PREFIX = 'mousse-incognito-'
const INCOGNITO_KEY = /^([A-Za-z0-9_-]{1,128})\.([A-Za-z0-9]{8,64})$/

/** Whether `key` may name an incognito session (`incognitoBrowserPartition`). */
export function isIncognitoSessionKey(key: unknown): key is string {
  return typeof key === 'string' && INCOGNITO_KEY.test(key)
}

/** The owner an incognito session belongs to (a chat's id, or a new chat's draft key), or undefined for a bad key. */
export function incognitoSessionOwner(key: unknown): string | undefined {
  return typeof key === 'string' ? INCOGNITO_KEY.exec(key)?.[1] : undefined
}

/** A new incognito session's key for `owner`, with a fresh nonce. */
export function newIncognitoSessionKey(owner: string): string {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${owner}.${nonce}`
}

/** The in-memory partition of `profileId`'s incognito session `key`. */
export function incognitoBrowserPartition(profileId: string, key: string): string {
  const id = profileId.trim().toLowerCase() || 'browser'
  return `${INCOGNITO_PREFIX}${id}--${key}`
}

/** The incognito session `partition` names for `profileId`, or undefined for any other partition. */
export function incognitoPartitionKey(profileId: string, partition: unknown): string | undefined {
  if (typeof partition !== 'string') return undefined
  const prefix = incognitoBrowserPartition(profileId, '')
  if (!partition.startsWith(prefix)) return undefined
  const key = partition.slice(prefix.length)
  return isIncognitoSessionKey(key) ? key : undefined
}

/** The partition of `profileId`'s tabs whose loopback is `node`'s. */
export function remoteBrowserPartition(profileId: string, node: string): string {
  return `${profilePartition(profileId)}${REMOTE_INFIX}${node}`
}

/** The computer a partition named by `remoteBrowserPartition` for `profileId` belongs to, or undefined for any other. */
export function remotePartitionNode(profileId: string, partition: unknown): string | undefined {
  if (typeof partition !== 'string') return undefined
  const prefix = `${profilePartition(profileId)}${REMOTE_INFIX}`
  if (!partition.startsWith(prefix)) return undefined
  const node = partition.slice(prefix.length)
  return isId('node', node) ? node : undefined
}

/**
 * The partition a guest attaches in, from the one its page names (`requested`) and the window's profile: a remote
 * partition of that profile and a node, or else the profile's own. Undefined when the page names a remote partition
 * that is not this profile's or not a node's: the guest is refused, never put in the profile's own session, where its
 * `localhost` would be this computer's.
 */
export function guestPartition(
  boundProfile: string,
  requested: unknown
): { partition: string; node?: string; botHomeThreadId?: string; incognitoKey?: string } | undefined {
  // An incognito chat's own in-memory session: only a valid one of this profile; any other that looks like one is
  // refused, never widened to the profile's own session, which is saved.
  const incognitoKey = incognitoPartitionKey(boundProfile, requested)
  if (incognitoKey) return { partition: requested as string, incognitoKey }
  if (typeof requested === 'string' && requested.startsWith(INCOGNITO_PREFIX)) return undefined
  // A bot's own session: only a valid one of this profile; a malformed or another profile's is refused, never widened
  // to the profile's own session, where the owner's sign-ins are.
  const botHomeThreadId = botPartitionHomeThread(boundProfile, requested)
  if (botHomeThreadId) return { partition: requested as string, botHomeThreadId }
  if (looksLikeBotPartition(requested)) return undefined
  const node = remotePartitionNode(boundProfile, requested)
  if (node) return { partition: remoteBrowserPartition(boundProfile, node), node }
  // A profile's own name may hold `-on-`; a remote partition's always ends `-on-nod_...`.
  if (typeof requested === 'string' && requested.includes(`${REMOTE_INFIX}nod_`)) return undefined
  return { partition: profilePartition(boundProfile) }
}

/**
 * The computer whose loopback a tab reaches: its thread's, when that thread runs on another computer, unless the tab
 * was opened as this computer's own (`local`). Undefined for a tab that browses from this computer.
 */
export function tabLoopbackNode(tab: { ownerThreadId?: string | null; local?: boolean }): string | undefined {
  if (tab.local) return undefined
  return parseQualifiedId(tab.ownerThreadId)?.node
}

/** The partition a tab's page loads in. */
export function browserTabPartition(
  profileId: string,
  tab: { ownerThreadId?: string | null; local?: boolean; bot?: boolean; incognitoKey?: string }
): string {
  // A tab made in an incognito chat browses in that chat's own in-memory session.
  if (tab.incognitoKey) return incognitoBrowserPartition(profileId, tab.incognitoKey)
  // A bot's tab loads only in that bot's partition: a malformed one names a bot partition main refuses, never the
  // profile's own session, where the owner's sign-ins are.
  if (tab.bot) return (tab.ownerThreadId ? botBrowserPartition(profileId, tab.ownerThreadId) : undefined) ?? `${profilePartition(profileId)}-bot-invalid`
  const node = tabLoopbackNode(tab)
  return node ? remoteBrowserPartition(profileId, node) : profilePartition(profileId)
}

/**
 * The partition Clear cookies and Clear cache empty for a tab: that computer's session for a tab whose loopback is
 * `node`'s, else the profile's own. Undefined when `node` is given but is not a node id, so a window can only name a
 * session Mousse makes for its own profile.
 */
export function clearedPartition(profileId: string, node: unknown, incognitoKey?: unknown): string | undefined {
  // An incognito tab's own session, never the profile's.
  if (incognitoKey !== undefined) return isIncognitoSessionKey(incognitoKey) ? incognitoBrowserPartition(profileId, incognitoKey) : undefined
  if (node === undefined) return profilePartition(profileId)
  return isId('node', node) ? remoteBrowserPartition(profileId, node) : undefined
}

/**
 * The proxy bypass rules of a remote partition: everything is bypassed (loaded directly from this computer) except
 * loopback. Chromium reads the list from the end: `<-loopback>` takes loopback out of the implicit bypass, so it goes
 * to the proxy; the link-local ranges after it stay direct; `*` bypasses the rest.
 */
export const REMOTE_PROXY_BYPASS_RULES = '*;<-loopback>;169.254.0.0/16;fe80::/10'
