import { directAddress, splitDirectAddress, type DeviceWay } from '../../../../shared/netEngine/local'
import { classOf } from '../../../../shared/netEngine/pairWays'
import { readPairingLink } from '../engineRows'

/**
 * What someone typed to add another computer: its Mousse link, an SSH login, or an address it shows with a code.
 * `way`: how that address would connect, where it says so itself; a computer's name doesn't.
 */
export type Typed = { kind: 'link'; ticket: string; host?: string } | { kind: 'ssh' } | { kind: 'address'; way?: DeviceWay }

export function readTyped(text: string): Typed | undefined {
  const value = text.trim()
  if (/^mousse:/i.test(value)) {
    const link = readPairingLink(value)
    return link && { kind: 'link', ...link }
  }
  if (/^[^\s@]+@[^\s@]+$/.test(value)) return { kind: 'ssh' }
  const read = directAddress(value, '1')
  if ('error' in read) return undefined
  const way = classOf(`tcp://${read.address}`)
  // A name says nothing about how it connects, though it reads as a public address.
  const named = /[a-z]/i.test(splitDirectAddress(read.address).host) && !read.address.startsWith('[')
  return { kind: 'address', ...(named || !way || way === 'ssh' ? {} : { way }) }
}
