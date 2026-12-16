import { useState } from 'react'
import type { NetEnginePlus } from '../../../shared/netEngine/local'
import { UserCircle } from '../../lib/icons'
import { paletteColorFor } from '../../lib/profilePalette'
import { plusAccountName } from '../netEngine/usePlusAccount'

/**
 * The Mousse ID account's picture: its profile picture (one of the default avatars or an uploaded photo, as Plus serves
 * it over https), else the username's initial, or a person icon when signed out. A picture that fails to load falls
 * back to the initial.
 */
export function PlusAvatar({ plus, large = false }: { plus?: NetEnginePlus; large?: boolean }) {
  const [failed, setFailed] = useState<string>()
  const className = `profile-avatar plus-avatar${large ? ' profile-avatar-large' : ''}`
  if (!plus?.linked) {
    return <span className={`${className} plus-avatar-empty`} aria-hidden="true"><UserCircle size={large ? 22 : 16} strokeWidth={1.8} /></span>
  }
  const url = plus.profile?.avatarUrl
  if (url && /^https:\/\//.test(url) && failed !== url) {
    return (
      <span className={`${className} plus-avatar-picture`} aria-hidden="true" data-plus-avatar="picture">
        <img src={url} alt="" referrerPolicy="no-referrer" draggable={false} onError={() => setFailed(url)} />
      </span>
    )
  }
  const name = plusAccountName(plus)
  return (
    <span className={className} style={{ background: paletteColorFor(name) }} aria-hidden="true" data-plus-avatar="initial">
      {name.slice(0, 1).toUpperCase()}
    </span>
  )
}
