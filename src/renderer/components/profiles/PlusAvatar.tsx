import type { NetEnginePlus } from '../../../shared/netEngine/local'
import { UserCircle } from '../../lib/icons'
import { paletteColorFor } from '../../lib/profilePalette'
import { plusAccountName } from '../netEngine/usePlusAccount'

/** Initial avatar for the Mousse Plus account this computer is linked to, or a person icon when signed out. */
export function PlusAvatar({ plus, large = false }: { plus?: NetEnginePlus; large?: boolean }) {
  const className = `profile-avatar plus-avatar${large ? ' profile-avatar-large' : ''}`
  if (!plus?.linked) {
    return <span className={`${className} plus-avatar-empty`} aria-hidden="true"><UserCircle size={large ? 22 : 16} strokeWidth={1.8} /></span>
  }
  const name = plusAccountName(plus)
  return (
    <span className={className} style={{ background: paletteColorFor(name) }} aria-hidden="true">
      {name.slice(0, 1).toUpperCase()}
    </span>
  )
}
