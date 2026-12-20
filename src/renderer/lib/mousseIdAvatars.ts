import cosmos from '../assets/avatars/cosmos.svg'
import ember from '../assets/avatars/ember.svg'
import glacier from '../assets/avatars/glacier.svg'
import hibiscus from '../assets/avatars/hibiscus.svg'
import honey from '../assets/avatars/honey.svg'
import iris from '../assets/avatars/iris.svg'
import lagoon from '../assets/avatars/lagoon.svg'
import lilac from '../assets/avatars/lilac.svg'
import pistachio from '../assets/avatars/pistachio.svg'
import sorbet from '../assets/avatars/sorbet.svg'
import tide from '../assets/avatars/tide.svg'
import truffle from '../assets/avatars/truffle.svg'
import { stableIndex } from './profilePalette'

export interface MousseIdAvatar {
  id: string
  name: string
  url: string
}

/** The default Mousse ID pictures: gradient folds with grain, in the order of the preview page. */
export const MOUSSE_ID_AVATARS: readonly MousseIdAvatar[] = [
  { id: 'lilac', name: 'Lilac', url: lilac },
  { id: 'sorbet', name: 'Sorbet', url: sorbet },
  { id: 'lagoon', name: 'Lagoon', url: lagoon },
  { id: 'pistachio', name: 'Pistachio', url: pistachio },
  { id: 'cosmos', name: 'Cosmos', url: cosmos },
  { id: 'honey', name: 'Honey', url: honey },
  { id: 'glacier', name: 'Glacier', url: glacier },
  { id: 'hibiscus', name: 'Hibiscus', url: hibiscus },
  { id: 'tide', name: 'Tide', url: tide },
  { id: 'truffle', name: 'Truffle', url: truffle },
  { id: 'iris', name: 'Iris', url: iris },
  { id: 'ember', name: 'Ember', url: ember }
]

/** The picture an account shows by default: picked from its key, so it stays the same everywhere and across restarts. */
export const mousseIdAvatarFor = (seed: string): MousseIdAvatar => MOUSSE_ID_AVATARS[stableIndex(seed, MOUSSE_ID_AVATARS.length)]!
