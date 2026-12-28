/**
 * The id of the thread that the create request `requestId` (a new UUID) makes. The window that asks and the computer that
 * makes the thread both work it out, so the window knows its chat's id before the chat is made. A caller never names a
 * thread, only its request, so it can neither reach a thread that is already there nor learn that there is one.
 */
export async function threadIdOfRequest(requestId: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`threads.create:${requestId}`))
  const hex = [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  // A UUID of version 8: its bits are the maker's own.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(12, 15)}-a${hex.slice(15, 18)}-${hex.slice(18, 30)}`
}
