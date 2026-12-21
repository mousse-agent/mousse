import { useEffect, useState, useSyncExternalStore } from 'react'
import { plusLinked, type NetEnginePlus } from '../../../shared/netEngine/local'
import defaultPicture from '../../assets/avatars/lilac.svg'
import { UserCircle } from '../../lib/icons'

/** How many times a retry of pictures that failed to load was asked for, and who to tell. */
let retries = 0
const retryListeners = new Set<() => void>()

/**
 * Every Mousse ID picture that failed to load tries again: on Refresh, and by itself when the network comes back
 * (`online`).
 */
export function retryPlusPictures(): void {
  retries++
  for (const listener of retryListeners) listener()
}

function followRetries(listener: () => void): () => void {
  if (!retryListeners.size) window.addEventListener('online', retryPlusPictures)
  retryListeners.add(listener)
  return () => {
    retryListeners.delete(listener)
    if (!retryListeners.size) window.removeEventListener('online', retryPlusPictures)
  }
}

const retryCount = () => retries

/**
 * The Mousse ID account's picture: the one its profile names (a default swirl or an uploaded photo, as Plus serves it),
 * else the `lilac` swirl Plus shows for an account with none. A person icon when signed out.
 */
export function PlusAvatar({ plus, large = false }: { plus?: NetEnginePlus; large?: boolean }) {
  // The picture that failed to load, and the retry it last failed at.
  const [failed, setFailed] = useState<{ url: string; retry: number }>()
  const retry = useSyncExternalStore(followRetries, retryCount, retryCount)
  const linked = plusLinked(plus)
  const url = linked ? plus?.profile?.avatarUrl : undefined
  // A retry asked for since the picture failed loads it off screen, and it shows only once it has loaded: the default
  // swirl stays meanwhile, and stays when it fails again.
  useEffect(() => {
    if (!failed || failed.url !== url || failed.retry === retry) return
    let current = true
    const probe = new Image()
    probe.referrerPolicy = 'no-referrer'
    probe.onload = () => {
      if (current) setFailed(undefined)
    }
    probe.onerror = () => {
      if (current) setFailed({ url: failed.url, retry })
    }
    probe.src = failed.url
    return () => {
      current = false
    }
  }, [failed, url, retry])
  const className = `profile-avatar plus-avatar${large ? ' profile-avatar-large' : ''}`
  if (!linked) {
    return <span className={`${className} plus-avatar-empty`} aria-hidden="true"><UserCircle size={large ? 22 : 16} strokeWidth={1.8} /></span>
  }
  // A picture that does not load (offline before it was ever cached, say) shows the default swirl instead.
  const picture = url && failed?.url !== url ? url : undefined
  return (
    <span className={className} data-plus-avatar={picture ? 'picture' : 'default'} aria-hidden="true">
      <img src={picture ?? defaultPicture} alt="" referrerPolicy="no-referrer" draggable={false}
        onError={picture ? () => setFailed({ url: picture, retry }) : undefined} />
    </span>
  )
}
