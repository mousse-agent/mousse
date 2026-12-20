import type { NetEnginePlus } from '../../../shared/netEngine/local'
import { UserCircle } from '../../lib/icons'
import { mousseIdAvatarFor } from '../../lib/mousseIdAvatars'
import { plusAccountEmail, plusAccountName } from '../netEngine/usePlusAccount'

/** The Mousse ID picture of the account this computer is linked to, or a person icon when signed out. */
export function PlusAvatar({ plus, large = false }: { plus?: NetEnginePlus; large?: boolean }) {
  const className = `profile-avatar plus-avatar${large ? ' profile-avatar-large' : ''}`
  if (!plus?.linked) {
    return <span className={`${className} plus-avatar-empty`} aria-hidden="true"><UserCircle size={large ? 22 : 16} strokeWidth={1.8} /></span>
  }
  // Picked from the account's email, so it keeps its picture across restarts and computers.
  const picture = mousseIdAvatarFor(plusAccountEmail(plus) ?? plusAccountName(plus))
  return (
    <span className={className} data-avatar={picture.id} aria-hidden="true">
      <img src={picture.url} alt="" draggable={false} />
    </span>
  )
}
