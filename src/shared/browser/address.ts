/**
 * What a person typed in a browser's address bar, as the address to load: shared by the Browser panel, its main-process
 * view and a thread's browser watched from the app, so each reads the same text the same way.
 *
 * - An explicit `http://` or `https://` address is kept as typed.
 * - A local or bare development host is loaded over HTTP: `localhost`, an IPv4 address, a bracketed IPv6 address
 *   (`[::1]:8317/path`) and a single-word host with a port (`devbox:3000`), each with an optional port, path, query or
 *   fragment.
 * - A domain (`example.com`, `docs.example.com:8443/a`) is loaded over HTTPS.
 * - Anything else, and anything with a space, is a web search.
 *
 * Browser-safe.
 */

export const BLANK_BROWSER_URL = 'about:blank'

const SEARCH_URL = 'https://www.google.com/search?q='
const REST = '(?:[/?#].*)?'
const LOCALHOST = new RegExp(`^localhost(?::\\d+)?${REST}$`, 'i')
const IPV4 = new RegExp(`^\\d{1,3}(?:\\.\\d{1,3}){3}(?::\\d+)?${REST}$`)
const IPV6 = new RegExp(`^\\[[0-9a-f:.]+\\](?::\\d+)?${REST}$`, 'i')
const DEV_HOST = new RegExp(`^[\\w-]+:\\d+${REST}$`, 'i')
const DOMAIN = new RegExp(`^[\\w-]+(?:\\.[\\w-]+)+(?::\\d+)?${REST}$`, 'i')

/** A bracketed IPv6 address the URL parser accepts as the host (so `[::1]` and `[0:0:0:0:0:0:0:1]`, never `[x]`). */
function isIpv6Address(text: string): boolean {
  if (!IPV6.test(text)) return false
  try {
    return new URL(`http://${text}`).hostname.startsWith('[')
  } catch {
    return false
  }
}

export function browserAddressUrl(input: string): string {
  const trimmed = input.trim()
  if (!trimmed) return BLANK_BROWSER_URL
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  if (/\s/.test(trimmed)) return `${SEARCH_URL}${encodeURIComponent(trimmed)}`
  if (LOCALHOST.test(trimmed) || IPV4.test(trimmed) || isIpv6Address(trimmed) || (DEV_HOST.test(trimmed) && !trimmed.includes('.'))) {
    return `http://${trimmed}`
  }
  if (DOMAIN.test(trimmed)) return `https://${trimmed}`
  return `${SEARCH_URL}${encodeURIComponent(trimmed)}`
}
