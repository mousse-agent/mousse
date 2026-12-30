import { useEffect, useState, useSyncExternalStore } from 'react'
import { asLinkPreview, LINK_PREVIEW_METHOD, type LinkPreview, type PreviewLink } from '../../shared/linkPreview'

/**
 * The previews this window shows, by the address each is of. The window never asks a site itself: this computer's
 * service reads and keeps them (`links.preview`), for a chat that runs here or on another computer alike.
 */

/** Previews kept in memory; one let go is read from the service again, which has its copy. */
const KEPT = 200
/** After this a link that had no preview is asked about again, when it is next shown. */
const NONE_MS = 10 * 60_000
/** A link being typed is asked about once it stays the same this long, never letter by letter. */
export const LINK_SETTLES_MS = 400

type Known = { preview: LinkPreview | null; at: number }
const known = new Map<string, Known>()
const reading = new Set<string>()
const listeners = new Set<() => void>()

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function read(address: string): void {
  const had = known.get(address)
  if (reading.has(address) || (had && (had.preview || Date.now() - had.at < NONE_MS))) return
  const request = window.mousse?.platformRequest?.request
  if (!request) return
  reading.add(address)
  void request<{ preview: unknown }>(LINK_PREVIEW_METHOD, { url: address })
    .then((answer) => asLinkPreview(answer?.preview), () => null)
    .then((preview) => {
      reading.delete(address)
      known.delete(address)
      known.set(address, { preview, at: Date.now() })
      if (known.size > KEPT) known.delete(known.keys().next().value!)
      for (const listener of listeners) listener()
    })
}

/** The preview of `link`: undefined while it is read, null when there is none. */
export function useLinkPreview(link: PreviewLink | null): LinkPreview | null | undefined {
  const address = link?.address
  const state = useSyncExternalStore(subscribe, () => (address ? known.get(address) : undefined))
  useEffect(() => { if (address) read(address) }, [address])
  return address ? state?.preview : null
}

/** `link` once it has stayed the same for a moment; null until then. */
export function useSettledLink(link: PreviewLink | null): PreviewLink | null {
  const address = link?.address
  const [settled, setSettled] = useState<string>()
  useEffect(() => {
    if (!address) return setSettled(undefined)
    const timer = setTimeout(() => setSettled(address), LINK_SETTLES_MS)
    return () => clearTimeout(timer)
  }, [address])
  return link && settled === address ? link : null
}
