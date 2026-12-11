export const MOUSSE_BROWSER_PARTITION = 'persist:mousse-browser'

export function profileBrowserPartition(profileId: string): string {
  const id = profileId.trim().toLowerCase()
  if (!id) return MOUSSE_BROWSER_PARTITION
  return `persist:mousse-profile-${id}`
}

/** Only normal web pages and an initial blank popup may stay inside Mousse. */
export function isAllowedBrowserPopupUrl(url: string): boolean {
  if (url === 'about:blank') return true
  try {
    const protocol = new URL(url).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}
