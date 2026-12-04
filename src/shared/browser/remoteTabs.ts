import { isId } from '../net/ids'
import { parseQualifiedId } from '../threadRef'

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
  tab: { ownerThreadId?: string | null; local?: boolean }
): string {
  const node = tabLoopbackNode(tab)
  return node ? remoteBrowserPartition(profileId, node) : profilePartition(profileId)
}

/**
 * The proxy bypass rules of a remote partition: everything is bypassed (loaded directly from this computer) except
 * loopback. Chromium reads the list from the end: `<-loopback>` takes loopback out of the implicit bypass, so it goes
 * to the proxy; the link-local ranges after it stay direct; `*` bypasses the rest.
 */
export const REMOTE_PROXY_BYPASS_RULES = '*;<-loopback>;169.254.0.0/16;fe80::/10'
