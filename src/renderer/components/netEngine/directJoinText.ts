const tries = (left: number): string => (left === 1 ? '1 try left' : `${left} tries left`)

/**
 * What the joiner's dialog says when a Pair with IP join ends, by the helper's code (pair-with-IP design §4, "The
 * flow"). One short line each; the same for every way an invitation can be missing, as the host answers on purpose.
 * `name`: the computer name typed, when one was: a name that can't be found or reached says to try its IP.
 */
export function directJoinText(error: string, attemptsLeft?: number, name?: string): string {
  const left = attemptsLeft === undefined ? '' : ` ${tries(attemptsLeft)}.`
  if (name)
    switch (error) {
      case 'not_found':
        return `Can’t find ${name}. Try its IP.`
      case 'unreachable':
      case 'not_mousse':
        return `Can’t reach ${name}. Try its IP.`
      case 'bad_address':
        return `Mousse doesn’t connect to ${name}. Try its IP.`
    }
  switch (error) {
    case 'not_found':
      return 'Can’t find that computer. Try its IP.'
    case 'unreachable':
      return 'Can’t reach that address.'
    case 'not_mousse':
      return 'Can’t reach Mousse at that address.'
    case 'bad_address':
      return 'Mousse doesn’t connect to that address.'
    case 'own_device':
      return 'That address is this computer.'
    case 'bad_code':
      return 'Type the 12-character code.'
    case 'invitation_invalid':
      return 'No open invitation at that address. Check the address and code, or ask for a new code.'
    case 'pairing_failed':
      return `That code didn’t work.${left}`
    case 'not_received':
      return `The connection dropped before the code arrived. Connect again.${left}`
    case 'attempts_exhausted':
      return 'No tries left. Ask for a new code.'
    case 'needs_update':
      return 'That computer needs a Mousse update.'
    case 'busy':
      return 'That computer is busy. Try again.'
    case 'declined':
      return 'That computer didn’t allow it.'
    case 'cancelled':
      return 'Cancelled.'
    case 'paused':
      return 'Networking is paused. Try again once it resumes.'
    case 'settled':
      return 'This pairing finished another way.'
    case 'removed':
      return 'Removed while pairing.'
    case 'store_failed':
      return 'Couldn’t save the pairing. Try again.'
    case 'bad_name':
      return 'This computer’s name can’t be sent. Rename it and try again.'
    case 'unsupported':
    case 'not_supported':
      return 'Update networking to pair with an IP address.'
    case 'connection_lost':
    case 'peer_offline':
      return 'Networking stopped before it finished. Connect again.'
    case 'deadline_exceeded':
      return 'It took too long. Try again.'
    default:
      return 'Couldn’t pair. Try again.'
  }
}
