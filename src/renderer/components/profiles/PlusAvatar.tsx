import { plusLinked, type NetEnginePlus } from '../../../shared/netEngine/local'
import { UserCircle } from '../../lib/icons'
import { paletteColorFor } from '../../lib/profilePalette'
import { plusAccountEmail, plusAccountName } from '../netEngine/usePlusAccount'

/** Initial avatar for the Mousse Plus account this computer is linked to, or a person icon when signed out. */
export function PlusAvatar({ plus, large = false }: { plus?: NetEnginePlus; large?: boolean }) {
  const className = `profile-avatar plus-avatar${large ? ' profile-avatar-large' : ''}`
  if (!plus || !plusLinked(plus)) {
    return <span className={`${className} plus-avatar-empty`} aria-hidden="true"><UserCircle size={large ? 22 : 16} strokeWidth={1.8} /></span>
  }
  // Coloured by the account, so it keeps its colour; lettered by the name it shows by, never the email's first letter.
  const name = plusAccountName(plus)
  const colourKey = plusAccountEmail(plus) ?? name
  return (
    <span className={className} style={{ background: paletteColorFor(colourKey) }} aria-hidden="true">
      {name.slice(0, 1).toUpperCase()}
    </span>
  )
}
