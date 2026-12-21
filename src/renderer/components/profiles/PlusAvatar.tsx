import { useState } from 'react'
import { plusLinked, type NetEnginePlus } from '../../../shared/netEngine/local'
import defaultPicture from '../../assets/avatars/lilac.svg'
import { UserCircle } from '../../lib/icons'

/**
 * The Mousse ID account's picture: the one its profile names (a default swirl or an uploaded photo, as Plus serves it),
 * else the `lilac` swirl Plus shows for an account with none. A person icon when signed out.
 */
export function PlusAvatar({ plus, large = false }: { plus?: NetEnginePlus; large?: boolean }) {
  const [failed, setFailed] = useState<string>()
  const className = `profile-avatar plus-avatar${large ? ' profile-avatar-large' : ''}`
  if (!plus || !plusLinked(plus)) {
    return <span className={`${className} plus-avatar-empty`} aria-hidden="true"><UserCircle size={large ? 22 : 16} strokeWidth={1.8} /></span>
  }
  // A picture that does not load (offline before it was ever cached, say) shows the default swirl instead.
  const url = plus.profile?.avatarUrl
  const picture = url && failed !== url ? url : undefined
  return (
    <span className={className} data-plus-avatar={picture ? 'picture' : 'default'} aria-hidden="true">
      <img src={picture ?? defaultPicture} alt="" referrerPolicy="no-referrer" draggable={false}
        onError={picture ? () => setFailed(picture) : undefined} />
    </span>
  )
}
